const admin = require("firebase-admin");

async function main() {
  const uid = process.argv[2];
  if (!uid) {
    console.error("Usage: npm run set-admin -- FIREBASE_USER_UID");
    process.exit(1);
  }
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    console.error("Set GOOGLE_APPLICATION_CREDENTIALS to a private service-account JSON file.");
    process.exit(1);
  }
  admin.initializeApp({ credential: admin.credential.applicationDefault() });
  await admin.auth().setCustomUserClaims(uid, { admin: true });
  console.log(`Admin claim granted to Firebase user ${uid}. Ask the user to sign out and sign in again.`);
  await admin.app().delete();
}
main().catch(error => { console.error(error); process.exit(1); });
