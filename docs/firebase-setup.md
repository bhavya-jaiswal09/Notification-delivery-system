# Firebase / FCM Setup Guide

The PUSH channel (`src/channels/push/push.channel.js` + `fcm.adapter.js`) uses
`firebase-admin` (already a real dependency - `package.json`) to send via FCM's HTTP v1 API.
This walks through getting the three env vars it needs from a real Firebase project.

## 1. Create (or reuse) a Firebase project

If one doesn't already exist for this platform's mobile app(s): go to the
[Firebase Console](https://console.firebase.google.com/), create a project, and add the Android
app (`triostack_crm_mobile_app`'s own package name - check `android/app/build.gradle`'s
`applicationId`) so `google-services.json` can be generated for the mobile side separately (see
that repo's own `docs/notifications-native.md`/`docs/api/notifications.md` for the mobile-side
half of this setup - out of scope here).

## 2. Generate a service account key

**This is the only piece this service actually needs.**

1. Firebase Console -> Project Settings (gear icon) -> **Service accounts** tab.
2. Click **Generate new private key** -> confirm -> a `.json` file downloads.
3. **Never commit this file.** Treat it exactly like the other secrets in `.env`
   (`ASYNC_EMAIL_SERVICE_API_TOKEN`, `WEBHOOK_SECRET_ENCRYPTION_KEY`, etc.) - `.gitignore`
   already excludes `.env`; make sure any copy of the raw JSON file itself never lands in the
   repo either.

The downloaded JSON looks like:

```json
{
  "type": "service_account",
  "project_id": "triostack-crm-12345",
  "private_key_id": "...",
  "private_key": "-----BEGIN PRIVATE KEY-----\nMIIEvQ...\n-----END PRIVATE KEY-----\n",
  "client_email": "firebase-adminsdk-xxxxx@triostack-crm-12345.iam.gserviceaccount.com",
  ...
}
```

## 3. Map it into this service's three env vars

`src/config/env.js`:

```env
FCM_PROJECT_ID=triostack-crm-12345
FCM_CLIENT_EMAIL=firebase-adminsdk-xxxxx@triostack-crm-12345.iam.gserviceaccount.com
FCM_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIEvQ...\n-----END PRIVATE KEY-----\n"
```

- `FCM_PROJECT_ID` = the JSON's `project_id`.
- `FCM_CLIENT_EMAIL` = the JSON's `client_email`.
- `FCM_PRIVATE_KEY` = the JSON's `private_key`, **verbatim, including the literal `\n`
  sequences** - `env.js` unescapes them itself (`.replace(/\\n/g, "\n")`), so paste the value
  exactly as it appears in the JSON file (with backslash-n, not real newlines) when setting it
  as a single-line `.env` value or a deployment platform's secret field. If your deployment
  platform's secret UI requires a real multi-line value instead, that also works - `env.js`'s
  `.replace()` is a no-op on an already-real-newline string.

## 4. Verify

```bash
# from notification-service/
node -e "
require('dotenv/config');
const { isPushConfigured } = await import('./src/config/env.js');
console.log('PUSH configured:', isPushConfigured());
"
```

Or just start the service and check `getCapabilities()` on the PUSH channel via
`GET /internal/analytics/overview` (the `channel` breakdown reflects real dispatch attempts) or
`/metrics`'s `notification_delivery_attempts_total{channel="PUSH"}` once a real event has gone
through - `isPushConfigured()` returning `false` at boot means `PUSH.dispatch()` will always
return `CHANNEL_NOT_CONFIGURED` (TERMINAL, immediate, no retry) rather than attempting FCM.

## 5. Real send test

`scripts/sendTestPush.js` (`npm run push:test-send`) exists specifically for this - sends one
real FCM message to a device token you provide, without going through the full event/policy
pipeline. Read that script before running it in a shared environment (it needs a real device
token registered via `POST /internal/devices` first, or one you already have).

## Rotating the key

Generate a new service account key (step 2), update the three env vars, redeploy. The old key
can be revoked from Firebase Console -> Service accounts -> the key's own row -> delete, once
the new one is confirmed working (check a real PUSH delivery succeeds after the redeploy, not
just that the service boots without error).

## Known limitations

- No key-rotation automation - manual, same as every other static credential this service uses
  (`ASYNC_EMAIL_SERVICE_API_TOKEN`, `WEBHOOK_SECRET_ENCRYPTION_KEY`).
- iOS (APNs via FCM) setup is not covered here - this service's own FCM integration is
  provider-agnostic (`firebase-admin` sends to whatever platform the registered device token
  belongs to), but the mobile app's own iOS-side FCM/APNs certificate setup is out of scope for
  this repo.
