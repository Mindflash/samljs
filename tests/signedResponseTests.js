const assert = require('assert');
const fs = require('fs');
const { promisify } = require('util');
const { test } = require('tap');
const { IdentityProvider, ServiceProvider } = require('..');
const { parseXml } = require('../lib/util.js');

test('round trips an IdP response using only the verified assertion', async function(t) {
	try {
		const idp = new IdentityProvider();
		const cert = fs.readFileSync(`${__dirname}/public.cert`, 'utf8');
		const issuer = 'https://idp.example.test';
		const email = 'learner@example.test';
		const notBefore = '2026-01-01T00:00:00.000Z';
		const notOnOrAfter = '2026-01-01T00:05:00.000Z';
		const response = await promisify(idp.generateAuthenticationResponse)({
			idp: { issuer, cert, privateKey: fs.readFileSync(`${__dirname}/private.key`, 'utf8') },
			sp: { authRequestId: '_request', acsUrl: 'https://sp.example.test/acs' },
			conditions: { audience: 'https://sp.example.test', notBefore, notOnOrAfter },
			subject: { email, attributes: [{ name: 'DisplayName', value: 'Test Learner' }] }
		});
		const read = promisify(ServiceProvider({ idp: { publicCert: cert } }).processAuthResponsePost);
		const profile = await read({ SAMLResponse: response, RelayState: 'state' });

		t.same(profile, {
			issuer,
			subject: { value: email, format: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress' },
			conditions: { NotBefore: notBefore, NotOnOrAfter: notOnOrAfter },
			attributes: { displayname: { value: 'Test Learner', format: '' } },
			relayState: 'state'
		});

		const xml = Buffer.from(response, 'base64').toString('utf8');
		const altered = xml.replace(/(<SignatureValue>)([A-Za-z])/, (match, tag, char) =>
			`${tag}${char === 'A' ? 'B' : 'A'}`);
		t.not(altered, xml, 'Replaced one character of the signature');
		await assert.rejects(read({ SAMLResponse: Buffer.from(altered).toString('base64') }),
			{ message: 'Response could not be verified using idp certificate.' });

		const noCertificate = promisify(ServiceProvider({ idp: {} }).processAuthResponsePost);
		await assert.rejects(noCertificate({ SAMLResponse: response }),
			{ message: 'IdP signing certificate is required.' });
		t.pass('A trusted certificate is required, and an invalid signature is rejected');
	} catch (err) {
		t.fail(String(err));
	} finally {
		t.end();
	}
});

test('returns errors through SP and IdP callbacks', async function(t) {
	try {
		const publicCert = fs.readFileSync(`${__dirname}/public.cert`, 'utf8');
		const read = promisify(ServiceProvider({ idp: { publicCert } }).processAuthResponsePost);
		const unsigned = fs.readFileSync(`${__dirname}/saml2TestResponseNoSign.xml`, 'base64');
		await assert.rejects(read({ SAMLResponse: {} }), { message: 'SAMLResponse must be a non-empty string in the posted body.' });
		await assert.rejects(read({ SAMLResponse: Buffer.from('<Response>').toString('base64') }),
			{ message: 'SAMLResponse is not well-formed XML.' });
		await assert.rejects(read({ SAMLResponse: unsigned }), { message: 'Response could not be verified using idp certificate.' });

		const idp = new IdentityProvider();
		await assert.rejects(promisify(idp.decodeAndParseAuthenticationRequest)({ SAMLRequest: 1 }),
			{ message: 'Request parameters must contain a non-empty SAMLRequest string.' });
		await assert.rejects(promisify(idp.generateAuthenticationResponse)({}), { message: 'An IdP signing key and certificate are required.' });
		await assert.rejects(promisify(ServiceProvider().generateAuthRequestRedirectURL)(),
			{ message: 'SP settings are required.' });
		const ambiguous = parseXml('<p:Response xmlns:p="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:a="urn:oasis:names:tc:SAML:2.0:assertion"><a:Assertion/><a:Assertion/></p:Response>');
		await assert.rejects(promisify(ServiceProvider().generateProfileFromResponse)({}, ambiguous),
			{ message: 'SAMLResponse must contain exactly one assertion.' });
		t.pass('Malformed inputs and missing settings reject');
	} catch (err) {
		t.fail(String(err));
	} finally {
		t.end();
	}
});
