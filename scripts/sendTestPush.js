import { sendPushMessage } from "../src/channels/push/fcm.adapter.js";
import { isPushConfigured } from "../src/config/env.js";

/**
 * Manual, one-off real-FCM verification tool - deliberately outside the HTTP API and the
 * event/delivery pipeline. Once real FCM_PROJECT_ID/FCM_CLIENT_EMAIL/FCM_PRIVATE_KEY are set
 * in .env (never committed - see .gitignore) and you have a real device/browser push token
 * (obtained by running the mobile app or web app and completing device registration), this
 * sends one real push straight through firebase-admin, without needing to fabricate an event,
 * a recipient, or devices rows first. Useful for isolating "is FCM itself configured/working"
 * from "is the rest of the pipeline (policy/preference/presence/outbox/worker) working."
 *
 * Usage:
 *   node scripts/sendTestPush.js --token <real-device-push-token> [--title "Hi"] [--body "Test push"]
 */

function parseArgs(argv) {
  const args = { title: "Test notification", body: "This is a manual FCM verification push." };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--token") args.token = argv[++i];
    else if (arg === "--title") args.title = argv[++i];
    else if (arg === "--body") args.body = argv[++i];
  }
  return args;
}

async function main() {
  const { token, title, body } = parseArgs(process.argv.slice(2));

  if (!isPushConfigured()) {
    console.error(
      "FCM is not configured - set real FCM_PROJECT_ID/FCM_CLIENT_EMAIL/FCM_PRIVATE_KEY in .env first (see .env.example)."
    );
    process.exitCode = 1;
    return;
  }

  if (!token) {
    console.error("Usage: node scripts/sendTestPush.js --token <real-device-push-token> [--title \"Hi\"] [--body \"Test push\"]");
    process.exitCode = 1;
    return;
  }

  const result = await sendPushMessage({
    pushToken: token,
    title,
    body,
    data: { type: "system", notification_id: `manual-test-${Date.now()}` }
  });

  if (result.success) {
    console.log(`Sent. externalReference=${result.externalReference}`);
    console.log("Check the device now - a real FCM send does not guarantee the OS displays it (app state/notification settings still apply).");
  } else {
    console.error(`Failed: errorClass=${result.errorClass} errorCode=${result.errorCode} - ${result.safeErrorMessage}`);
    if (result.tokenInvalid) {
      console.error("This token is permanently invalid/unregistered - get a fresh one from the device/browser.");
    }
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Unexpected error:", error);
  process.exitCode = 1;
});
