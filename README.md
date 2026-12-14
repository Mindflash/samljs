samljs
======

SAML library for nodejs.

## Upgrading to 5.0.0

- Node.js 16 or newer is required.
- The Service Provider requires a configured IdP signing certificate and rejects responses whose signature cannot be verified. Configure `settings.idp.publicCert` before upgrading.
- The Identity Provider signs new assertions with RSA-SHA256 (and uses SHA-256 for the digest). Check that relying parties accept these algorithms.
