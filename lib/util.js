var zlib = require('zlib');
var crypto = require('crypto');
const { DOMParser, onErrorStopParsing } = require('@xmldom/xmldom');
const { SignedXml } = require('xml-crypto');
const xpath = require('xpath');
var _ = require('lodash');

const protocolNamespace = 'urn:oasis:names:tc:SAML:2.0:protocol';
const assertionNamespace = 'urn:oasis:names:tc:SAML:2.0:assertion';
const select = xpath.useNamespaces({
	samlp: protocolNamespace,
	saml: assertionNamespace,
	ds: 'http://www.w3.org/2000/09/xmldsig#'
});
const responsePath = '/samlp:Response';
const assertionPath = `${responsePath}/saml:Assertion`;
const canonicalizationAlgorithm = 'http://www.w3.org/2001/10/xml-exc-c14n#';

function generateUniqueId() {
	var chars = "abcdef0123456789";
	var uniqueID = "";
	for (var i = 0; i < 20; i++) {
		uniqueID += chars.charAt(Math.floor((Math.random()*15)));
	}
	return "_" + uniqueID;
}
module.exports.generateUniqueId = generateUniqueId;

module.exports.cleanXML = function(xml) {
	return xml.replace(/\>\s*\</g, "><");
}

module.exports.deflateAndEncode = function(xml, cb) {
	zlib.deflateRaw(xml, function(err, deflatedXML) {
		if(err) return cb(err);
		deflatedXML = deflatedXML.toString("base64");
		cb(null, deflatedXML);
	});
};

module.exports.inflateAndDecode = function(base64, cb) {
	const decoded = Buffer.from(base64, 'base64');
	zlib.inflateRaw(decoded, function(err, inflatedXML) {
		if(err) return cb(err);
		cb(null, inflatedXML.toString());
	});
};

module.exports.decode = function(content, sourceEncoding, targetEncoding) {
	return Buffer.from(content, sourceEncoding).toString(targetEncoding);
};

function certToPEM(cert) {
	cert = cert.match(/.{1,64}/g).join('\n');
	cert = "-----BEGIN CERTIFICATE-----\n" + cert;
	cert = cert + "\n-----END CERTIFICATE-----\n";
	return cert;
}

function PEMToCert(pem) {
	var cert = [];
	_.each(pem.split("\n"), function(line) {
		if(line && line.indexOf("----") != 0) cert.push(line);
	});
	return cert.join("\n");
}

module.exports.certToPEM = certToPEM;
module.exports.PEMToCert = PEMToCert;

module.exports.signRequest = function(request, cert) {
	var signer = crypto.createSign('RSA-SHA1');
	signer.update(request);
	return signer.sign(cert, 'base64');
};

module.exports.parseXml = function(xml) {
	return new DOMParser({ onError: onErrorStopParsing }).parseFromString(xml, 'application/xml');
};

module.exports.selectSaml = select;

module.exports.verifyResponse = function(doc, xml, cert) {
	if (!doc || !cert || doc.doctype) return false;

	const assertions = select(assertionPath, doc);
	if (assertions.length !== 1) return false;

	const responseSignatures = select(`${responsePath}/ds:Signature`, doc);
	const signedPath = responseSignatures.length ? responsePath : assertionPath;
	const signatures = responseSignatures.length ? responseSignatures : select(`${assertionPath}/ds:Signature`, doc);
	if (signatures.length !== 1) return false;

	try {
		const signature = signatures[0];
		const expectedId = signature.parentNode.getAttribute('ID');
		if (!expectedId) return false;

		const sig = new SignedXml({
			publicCert: cert.includes('-----BEGIN CERTIFICATE-----') ? cert : certToPEM(cert),
			getCertFromKeyInfo: () => null
		});
		sig.loadSignature(signature);
		if (!sig.checkSignature(xml)) return false;

		const references = sig.getSignedReferences();
		if (references.length !== 1) return false;
		const verified = module.exports.parseXml(references[0]);
		const verifiedPath = signedPath === responsePath ? responsePath : '/saml:Assertion';
		const signedElement = select(verifiedPath, verified, true);
		if (!signedElement || signedElement.getAttribute('ID') !== expectedId) return false;
		if (signedPath === responsePath && select(assertionPath, verified).length !== 1) return false;
		return verified;
	} catch (err) {
		return false;
	}
};

module.exports.signAuthenticationResponse = function (xml, privateCertPem, cert) {
	if(!xml) return false;
	const sig = new SignedXml({
		privateKey: privateCertPem,
		publicCert: cert.includes('-----BEGIN CERTIFICATE-----') ? cert : certToPEM(cert),
		signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
		canonicalizationAlgorithm
	});
	sig.addReference({
		xpath: assertionPath,
		transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', canonicalizationAlgorithm],
		digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256'
	});
	sig.computeSignature(xml, {
		existingPrefixes: { samlp: protocolNamespace, saml: assertionNamespace },
		location: {
			reference: `/*[local-name()='Response' and namespace-uri()='${protocolNamespace}']/*[local-name()='Assertion' and namespace-uri()='${assertionNamespace}']/*[local-name()='Subject' and namespace-uri()='${assertionNamespace}']`,
			action: 'before'
		}
	});
	const signedXml = sig.getSignedXml();
	return signedXml.startsWith('<?xml') ? signedXml : `<?xml version="1.0" encoding="UTF-8"?>\n${signedXml}`;
};

module.exports.generateAuthRequestParams = function(settings, overrides) {
	var params = overrides || {};
	
	// these are the parameters to the ejs template
	_.defaults(params, {
		"uniqueId" : generateUniqueId(),
		"issueInstant" : new Date().toISOString(),
		"version" : "2.0",
		"protocolBinding": "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST",
		"assertionConsumerServiceUrl" : settings.sp.assertionConsumerServiceUrl,
		"spInitiatedRedirectUrl" : settings.idp.spInitiatedRedirectUrl,
		"issuer" : settings.sp.issuer,
		"nameIdFormat" : settings.sp.nameIdFormat || "urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified",
		"nameIdAllowCreate" : settings.sp.nameIdAllowCreate || "true",
		"relayState" : null,
		"requestedAuthenticationContext" : {
			"comparison" : "exact",
			"authenticationContextClassRef" : settings.idp.authenticationContextClassRef || "urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport"
		}
	});

	if(settings.idp.noAuthContext) params.requestedAuthenticationContext = null;
	return params;
};

module.exports.generateAuthResponseParams = function(settings, overrides) {
	overrides = overrides || {};

	var now = new Date();
	
	// these are the parameters to the ejs template
	return _.defaults(overrides, {
		responseId: generateUniqueId(),
		assertionId: generateUniqueId(),
		spAssertionId: settings.sp.authRequestId,
		timestamp: now.toISOString(),
		notOnOrAfter: settings.conditions.notOnOrAfter,
		acsUrl: settings.sp.acsUrl,
		issuer: settings.idp.issuer,
		nameQualifier: settings.idp.nameQualifier,
		email: settings.subject.email,
		sessIndex: settings.subject.sessIdEncrypted,
		attributes: settings.subject.attributes,
		conditions: settings.idp.excludeConditions ? null : settings.conditions,
		excludeInResponseTo: settings.idp.excludeInResponseTo || false
	});	
};
