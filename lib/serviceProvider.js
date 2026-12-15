var ejs = require('ejs');
var util = require('./util.js');
var fs = require('fs');
var _ = require('lodash');
const { callbackify, promisify } = require('util');
var querystring = require('querystring');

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
		// optional: function hook to inspect xml after verifying its signature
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
	
	const generateAuthRequestRedirectURL = callbackify(async function() {
		const url = settings.idp && settings.idp.spInitiatedRedirectUrl;
		if (!settings.sp) throw new Error('SP settings are required.');
		if (!url) throw new Error('IdP redirect URL is required.');
		const template = settings.authRequestTemplateXML || await fs.promises.readFile(settings.authRequestTemplateXMLFile, 'utf8');
		const xml = ejs.render(template.toString(), util.generateAuthRequestParams(settings));
		const request = settings.verifyAuthRequest ? await promisify(settings.verifyAuthRequest).call(settings, xml) : xml;
		const query = { SAMLRequest: await promisify(util.deflateAndEncode)(request) };
		if (settings.relayState) query.RelayState = settings.relayState;
		if (settings.sp.privateCert) {
			query.SigAlg = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';
			query.Signature = util.signRequest(querystring.stringify(query), settings.sp.privateCert);
		}
		const fragmentStart = url.indexOf('#');
		const endpoint = fragmentStart === -1 ? url : url.slice(0, fragmentStart);
		const fragment = fragmentStart === -1 ? '' : url.slice(fragmentStart);
		const delimiter = endpoint.includes('?') ? '&' : '?';
		return `${endpoint}${delimiter}${querystring.stringify(query)}${fragment}`;
	});

	const processAuthResponsePost = callbackify(async function(postBody) {
		const samlResponse = postBody && postBody.SAMLResponse;
		if (typeof samlResponse !== 'string' || !samlResponse.trim()) {
			throw new Error('SAMLResponse must be a non-empty string in the posted body.');
		}
		const cert = settings.idp && settings.idp.publicCert;
		if (typeof cert !== 'string' || !cert.trim()) throw new Error('IdP signing certificate is required.');

		const xml = Buffer.from(samlResponse, 'base64').toString('utf8');
		if (settings.verifyAuthResponsePreSig) await promisify(settings.verifyAuthResponsePreSig).call(settings, xml);
		let doc;
		try {
			doc = util.parseXml(xml);
		} catch (err) {
			throw new Error('SAMLResponse is not well-formed XML.', { cause: err });
		}
		const verified = util.verifyResponse(doc, xml, cert);
		if (!verified) throw new Error('Response could not be verified using idp certificate.');
		if (settings.verifyAuthResponsePostSig) await promisify(settings.verifyAuthResponsePostSig).call(settings, xml);

		const root = verified.documentElement;
		return root.localName === 'Assertion' ? generateProfile(postBody, root, root) : profileFromResponse(postBody, verified);
	});

	function profileFromResponse(postBody, doc) {
		const response = util.selectSaml('/samlp:Response', doc, true);
		if (!response) throw new Error('No document response');
		const assertions = util.selectSaml('saml:Assertion', response);
		if (!assertions.length) throw new Error('No document assertion');
		if (assertions.length !== 1) throw new Error('SAMLResponse must contain exactly one assertion.');
		return generateProfile(postBody, assertions[0], response);
	}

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
		generateProfileFromResponse : callbackify(async function(postBody, doc) {
			return profileFromResponse(postBody, doc);
		})
	};
};
