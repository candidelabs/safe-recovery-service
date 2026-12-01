# Message templates

Every email and SMS the service sends is rendered from the [Mustache](https://mustache.github.io/mustache.5.html) templates in this directory. There are two ways to change them:

1. **Brand settings** (`messages.brand` in `config.json`): name, logo, color, links and footer, shown by these templates. Enough for most deployments.
2. **Your own templates** (`messages.templatesDir`): a directory laid out like this one. Each file you put there replaces the built-in file at the same path; every file you leave out keeps the built-in version. Copy only the files you want to change.

Templates are read and checked once, at boot. A template with a syntax error stops the service from starting, with its path in the error. Files in `templatesDir` that match no template are ignored and listed in a warning (`unknown message template files ignored`), which catches misspelt names.

To see the result, render every message with sample data:

```bash
bun run messages:preview                      # uses config.json, writes build/message-previews/
bun run messages:preview --config my.json --out /tmp/previews
```

Open `index.html` in the output directory: each email is shown as a mail client would render it, with its subject, plain-text version and SMS.

## Layout

```
email/
  layout.html                  shared HTML shell: header (logo or name), the card, footer
  layout.txt                   shared plain-text shell
  partials/*.html              snippets used as {{> name}} in any HTML template
  <message>/subject.txt        subject line
  <message>/preheader.txt      the preview line inboxes show after the subject
  <message>/body.html          the content of the card
  <message>/body.txt           the plain-text version of the content
sms/
  <message>.txt
```

| `<message>` | Sent when |
| --- | --- |
| `auth-registration-otp` | an account registers this email address or phone number as a recovery method (`POST /v1/auth/register` without a `verifiedTargetToken`) |
| `signature-request-otp` | a recovery asks the service's guardian for its signature (`POST /v1/auth/signature/request`), to every registered method |
| `alert-subscription-otp` | an owner subscribes this address or number to security alerts (`POST /v1/alerts/subscribe` without a `verifiedTargetToken`) |
| `target-verification-otp` | an app verifies this address or number, registered or not (`POST /v1/auth/verification/request`). The `verifiedTargetToken` it yields stands in for a code in the account lookup, `register`, `subscribe` and the sponsored deployment, never in a recovery |
| `notification` | the indexer finds guardian or recovery events on a subscribed account (batched per recipient for 60 seconds) |

`layout.html` gets the rendered `body.html` as `{{{content}}}` (triple braces: it is HTML already), and `subject` and `preheader` as rendered text. `layout.txt` gets the rendered `body.txt` as `{{content}}`.

## Escaping

In HTML templates `{{value}}` is HTML-escaped; use `{{{value}}}` only for HTML you produced yourself. Subjects, preheaders, `.txt` bodies and SMS are not escaped. Whitespace in subjects and preheaders collapses to single spaces, so they can span several lines.

Keep SMS templates to plain ASCII: a single character outside the GSM-7 set (an ellipsis, curly quotes, an emoji) makes the carrier send every segment of the message as UCS-2, 70 characters instead of 160. That is why `short` addresses use `...` in SMS and `…` in emails.

## Values

Every template sees:

| Value | |
| --- | --- |
| `brand.name`, `brand.logoUrl`, `brand.logoWidth`, `brand.websiteUrl`, `brand.appUrl`, `brand.supportEmail`, `brand.footerText` | `messages.brand` (unset values are empty, so `{{#brand.appUrl}}…{{/brand.appUrl}}` shows a block only when set) |
| `theme.primary` | the brand color, for fills (buttons, marks) |
| `theme.primaryText` | the brand color darkened until it reads on white, for text and links |
| `theme.onPrimary` | white or near-black, whichever reads on `theme.primary` |
| `theme.primarySoft`, `theme.primaryBorder` | light tints of the brand color |
| `theme.page`, `theme.card`, `theme.panel`, `theme.border`, `theme.ink`, `theme.text`, `theme.muted` | neutral palette |
| `theme.danger*`, `theme.warning*`, `theme.success*` | status colors, each with `Soft` (background) and `Border` variants |
| `theme.font`, `theme.mono` | font stacks |
| `year` | the current year |

An **address** is `{address, short, url}`: `address` is the checksummed address, `short` is `0x1234…abcd`, `url` links it on the network's block explorer (`networks.<name>.blockExplorerUrl`), empty when none is configured. The partial `{{> address}}` prints an address, linked when it can be.

### The one-time code messages

| Value | |
| --- | --- |
| `otp` | the code |
| `expiresInMinutes` | how long it is valid |
| `account` | the account (an address); empty for `target-verification-otp`, which verifies the address or number itself |
| `network.name`, `network.chainId` | the chain the code is for; empty for `alert-subscription-otp`, whose alerts cover every chain, and for `target-verification-otp` |
| `newOwners` (list of addresses), `newOwnerCount`, `newThreshold` | `signature-request-otp` only: the owners and threshold the account will have after the recovery |

### `notification`

| Value | |
| --- | --- |
| `summaries` | one entry per account, chain and recovery module (see below) |
| `count`, `isBatch` | how many summaries; whether there are several |
| `headline.recoveryExecuted`, `headline.recoveryFinalized`, `headline.recoveryCanceled`, `headline.settingsChanged` | exactly one is true: the most serious event of the batch, in that order |
| `primary` | the summary the headline is about |

Each summary has:

| Value | |
| --- | --- |
| `account` | the account (an address) |
| `network.name`, `network.chainId` | its chain |
| `module` | the recovery module (an address) with `version` and `recoveryPeriod` ("7 days") |
| `recovery` | the latest recovery event, if any: `executed` / `finalized` / `canceled` (one is true), `newOwners` (addresses), `hasNewOwners`, `newThreshold`, `nonce`, `executeAfter` ("17 Nov 2026, 14:05 UTC") and `executeAfterIso` (executed only: when it can be finalized), `guardianApprovals` (executed only), `blockNumber`, `transaction` (`hash`, `short`, `url`) |
| `guardians` | `hasChanges`, `added` / `removed` (addresses), `hasAdded` / `hasRemoved`, `addedCount` / `removedCount`, `threshold` (the new guardian threshold when it changed), `current` (addresses, each with `isNew`), `currentCount`, `hasCurrent` |
| `isLegacy`, `legacy.header`, `legacy.lines` | a notification stored before these templates existed has only its original plain-text summary: `legacy` holds it and `module`, `recovery` and `guardians` are empty (`account` and `network` are read from the header when possible) |
