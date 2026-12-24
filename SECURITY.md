# Security

## Reporting a problem

Please do not open a public issue for a security problem. Use **Report a vulnerability** on the repository's Security tab. Include what you did, what happened and what you expected. We will answer as soon as we can.

## What Kavalo does

- Sign-in is one signed message (Sign-In with Ethereum). Kavalo never asks for a private key or a seed phrase, never sends a transaction and never asks for a token approval.
- Session cookies are HttpOnly, Secure and SameSite.
- Agent tokens are stored hashed and can be scoped (read, write, admin) and limited to projects.
- Destructive agent actions wait for a person's approval. Every call is written to the audit trail.
- In hosted mode each wallet has its own database file.

## Scope

The engine and web files in this repository, and the hosted service at kavalo.xyz.
