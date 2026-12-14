var ejs = require('ejs');
var util = require('./util.js');
var fs = require('fs');
var _ = require('lodash');
var zlib = require('zlib');
var querystring = require('querystring');
var urlUtil = require('url');

module.exports = function(settings) {
	settings = settings || {};
	
	_.defaults(settings, {
		// optional: raw ejs template string
		"authRequestTemplateXML" : null,
		// optional: will use this file if authRequestTemplateXML is not supplied
		"authRequestTemplateXMLFile" : __dirname + "/../xml-templates/authnRequest-default.ejs",
		// optional: function hook to alter/inspect xml packet before packing
		"verifyAuthRequest" : null,
		// optional: function hook to alter/inspect xml packet before verifying signing, cannot alter xml
		"verifyAuthResponsePreSig" : null,
		// optional: function hook to alter/inspect xml packet after verifying signing, can alter xml
		"verifyAuthResponsePostSig" : null,
		// optional: will be passed to idp via auth request, then passed back from idp to sp in auth response
		"relayState" : null,
		// required
		"sp" : null,
		// required
		"idp" : null
	});
	
	if(settings.sp) {
		_.defaults(settings.dp, {
			// required
			"assertionConsumerServiceUrl" : null,
			// required
			"issuer" : null,
			"nameIdFormat" : "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified",
			"nameIdAllowCreate" : "true",
			// optional, for signing auth requests. idp must have public key.
			// (not currently implemented)
			"privateCert" : null,
			"publicCert" : null
		});
	}

	if(settings.idp) {
		_.defaults(settings.idp, {
			// required, unless spInitiatedPostUrl is supplied
			"spInitiatedRedirectUrl" : null,
			// required, unless spInitiatedRedirectUrl is supplied
			// (not currently implemented)
			"spInitiatedPostUrl" : null,
			// required
			"issuer" : null,
			// required to verify auth responses
			"publicCert" : null
		});
	}	
	
	var generateAuthRequestXML = function(cb) {
		var pack = function (err, xml) {
			if(err) return cb(err);
			util.deflateAndEncode(xml, cb);
		};
		
		var render = function(err, ejsTemplate) {
			if (err) return cb(err);
			
			var authRequestParams = util.generateAuthRequestParams(settings);
			var renderedXML = ejs.render(ejsTemplate.toString(), authRequestParams);

			if(settings.verifyAuthRequest) {
				settings.verifyAuthRequest(renderedXML, pack);
			} else {
				pack(null, renderedXML);	
			}			
		};
		
		if(settings.authRequestTemplateXML) {
			render(null, settings.authRequestTemplateXML);
		} else {
			fs.readFile(settings.authRequestTemplateXMLFile, render);
		}		
	};
	
	var generateAuthRequestRedirectURL = function(cb) {
		var finish = function(err, samlRequest) {
			if(err) return cb(err);

			var queryStringArgs = {
				SAMLRequest: samlRequest
			};

			if(settings.relayState) {
				queryStringArgs.RelayState = settings.relayState;
			}
			
			if (settings.sp.privateCert) {
				queryStringArgs.SigAlg = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';
				queryStringArgs.Signature = util.signRequest(querystring.stringify(queryStringArgs), settings.sp.privateCert);
			}
			
			var delimiter = urlUtil.parse(settings.idp.spInitiatedRedirectUrl).search ? "&" : "?";
			var url = settings.idp.spInitiatedRedirectUrl + delimiter +  querystring.stringify(queryStringArgs);

			cb(null, url);
		};
		
		generateAuthRequestXML(finish);
	};
	
	var processAuthResponsePost = function(postBody, cb) {
		var samlResponse = postBody.SAMLResponse;
		if(!samlResponse) {
			return cb(Error("SAMLResponse not found in posted body."));
		}
		
		var xml = util.decode(samlResponse, "base64", "utf8");
		let verified;

		var parse = function(err) {
			if(err) return cb(err);
			const root = verified.documentElement;
			if (root.localName === 'Assertion') return cb(null, generateProfile(postBody, root, root));
			generateProfileFromResponse(postBody, verified, cb);
		};
		
		var verify = function(err) {
			if(err) return cb(err);

			try {
				verified = util.verifyResponse(util.parseXml(xml), xml, settings.idp.publicCert);
			} catch (err) {
				return cb("Response could not be verified using idp certificate.");
			}
			if (!verified) {
				return cb("Response could not be verified using idp certificate.");
			}

			if(settings.verifyAuthResponsePostSig) {
				settings.verifyAuthResponsePostSig(xml, parse);
			} else {
				parse();
			}
		};
				
		if(settings.verifyAuthResponsePreSig) {
			settings.verifyAuthResponsePreSig(xml, verify);
		} else {
			verify();
		}		
	};
	
	var generateProfileFromResponse = function(postBody, doc, cb) {
		const response = util.selectSaml('/samlp:Response', doc, true);
		if (!response) {
			return cb(new Error("No document response"));
		}
		
		const assertion = util.selectSaml('saml:Assertion', response, true);
		if (!assertion) {
			return cb(new Error("No document assertion"));
		}
		return cb(null, generateProfile(postBody, assertion, response));
	};

	function generateProfile(postBody, assertion, issuerParent) {
		const profile = {};
		const issuer = util.selectSaml('saml:Issuer', issuerParent, true);
		if (issuer) {
			profile.issuer = issuer.textContent;
		}
		
		const nameID = util.selectSaml('saml:Subject/saml:NameID', assertion, true);
		if (nameID) {
			profile.subject = {
				value: nameID.textContent,
				format: nameID.getAttribute('Format') || ''
			};
		}
		
		const conditions = util.selectSaml('saml:Conditions', assertion, true);
		if(conditions) {
			profile.conditions = {
				NotBefore: conditions.getAttribute('NotBefore') || '',
				NotOnOrAfter: conditions.getAttribute('NotOnOrAfter') || ''
			};
		}

		const attributes = util.selectSaml('saml:AttributeStatement/saml:Attribute', assertion);
		if (attributes) {
			const attribs = profile.attributes = {};
			attributes.forEach(function (attribute) {
				const name = attribute.getAttribute('Name');
				const val = util.selectSaml('saml:AttributeValue', attribute, true);
				if(name && val && val.firstChild) {
					attribs[name.toLowerCase()] = {
						value: val.textContent,
						format: attribute.getAttribute('NameFormat') || ''
					}
				}
			});

			if (!profile.attributes.mail && profile.attributes['urn:oid:0.9.2342.19200300.100.1.3']) {
				// See http://www.incommonfederation.org/attributesummary.html for definition of attribute OIDs
				profile.attributes.mail = profile.attributes['urn:oid:0.9.2342.19200300.100.1.3'];
			}

			if (!profile.attributes.email && profile.attributes.mail) {
				profile.attributes.email = profile.attributes.mail;
			}
		}

		if(postBody.RelayState) {
			profile.relayState = postBody.RelayState;
		}

		return profile;
	}
	
	return {
		generateAuthRequestRedirectURL : generateAuthRequestRedirectURL,
		processAuthResponsePost : processAuthResponsePost,
		generateProfileFromResponse : generateProfileFromResponse
	};
};
