const { callbackify, promisify } = require('util');
const util = require('./util.js');
const xpath = require('xpath');
const ejs = require('ejs');
const fs = require('fs');

module.exports = function() {
	
	const authResponseTemplate = `${__dirname}/../xml-templates/authnResponse-default.ejs`;
	
	async function decodeAndParseAuthenticationRequest(requestParams) {
		const xml = await decodeAuthenticationRequest(requestParams);
		let doc;
		try {
			doc = util.parseXml(xml);
		} catch (err) {
			throw new Error('SAMLRequest is not well-formed XML.', { cause: err });
		}
		const requestData = parseAuthenticationRequest(doc);
		if (requestParams.RelayState) requestData.relayState = requestParams.RelayState;
		requestData.requestPostBinding = Buffer.from(xml, 'utf8').toString('base64');
		return requestData;
	}

	function parseAuthenticationRequest(doc) {
		var requestData = {};
		var request = xpath.select1("*[local-name(.)='AuthnRequest']", doc);
		if (!request) {
			throw new Error('No document request');
		}
		
		requestData.authRequestId = request.getAttribute("ID");
		requestData.issueInstant = request.getAttribute("IssueInstant");
		requestData.acsUrl = request.getAttribute("AssertionConsumerServiceURL");
		
		var issuer = xpath.select1("*[local-name(.)='Issuer']", request);
		if (!issuer || !issuer.textContent) {
			throw new Error('No document issuer');
		}
		requestData.issuer = issuer.textContent;
		
		requestData.nameIDPolicies = [];
		var nameIds = xpath.select("*[local-name(.)='NameIDPolicy']", request);
		if(nameIds) {
			for (var i = 0; i < nameIds.length; i++) {
				var nameId = nameIds[i];
				requestData.nameIDPolicies.push({
					allowCreate: nameId.getAttribute('AllowCreate'),
					format: nameId.getAttribute('Format')
				});
			}
		}
		
		return requestData;
	}
	
	async function decodeAuthenticationRequest(requestParams) {
		const request = requestParams && requestParams.SAMLRequest;
		if (typeof request !== 'string' || !request.trim()) {
			throw new Error('Request parameters must contain a non-empty SAMLRequest string.');
		}
		if (requestParams.binding === 'redirect') {
			return promisify(util.inflateAndDecode)(request);
		}
		return Buffer.from(request, 'base64').toString('utf8');
	}
	
	async function generateAuthenticationResponse(settings) {
		if (!settings || !settings.idp || !settings.idp.privateKey || !settings.idp.cert) {
			throw new Error('An IdP signing key and certificate are required.');
		}
		const template = await fs.promises.readFile(authResponseTemplate, 'utf8');
		const xml = ejs.render(template, util.generateAuthResponseParams(settings));
		const signedXml = util.signAuthenticationResponse(xml, settings.idp.privateKey, settings.idp.cert);
		if (settings.binding === 'redirect') return promisify(util.deflateAndEncode)(signedXml);
		return Buffer.from(signedXml, 'utf8').toString('base64');
	}
	
	return {
		decodeAndParseAuthenticationRequest: callbackify(decodeAndParseAuthenticationRequest),
		decodeAuthenticationRequest: callbackify(decodeAuthenticationRequest),
		generateAuthenticationResponse: callbackify(generateAuthenticationResponse)
	}
};
