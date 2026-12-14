const assert = require('assert');
const fs = require('fs');
const { promisify } = require('util');
const { test } = require('tap');
const { IdentityProvider, ServiceProvider } = require('..');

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
			err => err === 'Response could not be verified using idp certificate.');

		const noCertificate = promisify(ServiceProvider({ idp: {} }).processAuthResponsePost);
		await assert.rejects(noCertificate({ SAMLResponse: response }),
			err => err === 'Response could not be verified using idp certificate.');
		t.pass('A trusted certificate is required, and an invalid signature is rejected');
	} catch (err) {
		t.fail(String(err));
	} finally {
		t.end();
	}
});
