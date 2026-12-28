# Security Policy

## Reporting a vulnerability

Please report security issues privately. Do not open a public issue, pull request or discussion for one.

Send the report through GitHub's private vulnerability reporting: open the [report form](https://github.com/candidelabs/safe-recovery-service/security/advisories/new), or use the **Report a vulnerability** button on the repository's Advisories page. Only you and the maintainers can read it.

A report is easiest to act on when it has:

- what is affected: the endpoint, file or configuration option, and the commit you tested;
- the steps to reproduce it, or a proof of concept;
- what an attacker gains, and what they need to start with (an account address, a registered email address or phone number, a position on the network);
- a fix, if you have one in mind.

## What to expect

- We aim to acknowledge a report within 3 working days.
- We aim to tell you within 10 working days whether we could reproduce it and how serious we think it is.
- We keep you informed while we work on a fix, and you are welcome to review it before it is released.
- When the fix is released, we publish a GitHub security advisory that describes the issue, the versions affected and the fix.

## Disclosure

We ask you to keep the details private until the advisory is published, so that people running the service have time to update. We aim to publish within 90 days of the report, and sooner when the fix is ready sooner. If we need longer, we say why and agree a date with you.

## Credit

We credit the people who report a vulnerability in its advisory, by the name or handle and the affiliation they choose. Tell us how you want to be named, or that you prefer not to be.

## Scope

In scope is the code in this repository: the HTTP API, registrations and one-time codes, signature requests, recovery requests, alert subscriptions and their delivery, the indexer, the transaction executor, the message templates and the handling of the configuration.

Not covered by this policy:

- The smart contracts the service works with, such as the Safe contracts and the Social Recovery Module. Report those to their own repositories.
- Third-party dependencies. Report those to their maintainers, and tell us when the way this service uses one makes it exploitable here.
- The setup of a deployment you do not operate (its reverse proxy, database, secrets or network). Report that to whoever runs it. For a deployment run by the maintainers of this repository, report it here.

## Testing

- Test against an instance you run yourself (see the [README](README.md)) and with accounts, email addresses and phone numbers that are yours.
- Do not send messages to addresses or numbers that are not yours, read or change data of accounts that are not yours, or degrade a service that other people use.
- If you come across someone else's data, stop, do not keep it, and tell us in the report.

## Supported versions

Security fixes are made on the `main` branch. There are no maintained release branches, so the fixed version is the latest `main`.
