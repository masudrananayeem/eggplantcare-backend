# EggplantCare AI — Admin Panel Deep Audit (V4)

## সারসংক্ষেপ
Admin panel-এর authentication flow, custom-claim authorization, Firestore read pattern, pagination, stale response handling, status indicators, error/empty/loading states, accessibility এবং responsive layout পুনরায় পর্যালোচনা করা হয়েছে। V3-এর তুলনায় Admin panel-এ নিচের পরিবর্তনগুলো করা হয়েছে।

## গুরুত্বপূর্ণ উন্নয়ন

1. **Admin claim UI-level pre-check:** Login-এর পর Firebase ID token থেকে `admin === true` যাচাই করা হয়। claim না থাকলে admin dashboard বা Firestore data load না করে Access Restricted screen দেখায়। এটি UX guard; প্রকৃত নিরাপত্তা Firestore Rules-ই নিশ্চিত করে।
2. **Bounded Firestore reads:** আগের মতো `users` ও `scans` collection-এর সব document একবারে download করা হয় না। মোট user/scan সংখ্যা `getCountFromServer` aggregation দিয়ে আনা হয় এবং latest scan page-এ সর্বোচ্চ ২০টি record আনা হয়।
3. **Scan pagination:** ২০টি করে latest scan দেখানো হয়; Next/Previous cursor pagination যোগ করা হয়েছে।
4. **Disease breakdown-এর সততা:** breakdown latest সর্বোচ্চ ১০০টি scan-এর sample থেকে হিসাব হয়। UI-তে sample size ও total scan count স্পষ্টভাবে দেখানো হয়; একে পুরো database-এর distribution বলে ভুল বোঝানো হয় না।
5. **Account switch/sign-out safety:** আগের account-এর asynchronous Firestore response দেরিতে ফিরে এলে নতুন session-এ private data পুনরায় বসাতে পারে না—এমন guard যোগ করা হয়েছে।
6. **Separate service status:** Backend API reachability এবং AI inference endpoint configuration আলাদা metric হিসেবে দেখানো হয়।
7. **Unauthorized state:** valid login থাকলেও custom claim না থাকলে স্পষ্ট access-denied screen ও sign-out action দেখায়।
8. **Improved admin UX:** mobile responsive layout, scan search (বর্তমান page-এ), loading/empty/error state, last refreshed time, accessible form labels, semantic table headers, focus states ও reduced-motion support যোগ করা হয়েছে।
9. **Preview data honesty:** preview mode-এ কোনো fabricated user/scan/metric দেখানো হয় না।

## Security model
- Admin claim অবশ্যই Firebase Auth ID token-এর `admin: true` হতে হবে।
- Firestore Rules-এ `isAdmin()` custom claim যাচাই করা হয়; client-side claim check নিরাপত্তার বিকল্প নয়।
- Admin dashboard-এ বর্তমানে email, scan disease, user UID (আংশিক) ও confidence দেখা যায়। Leaf image বা ব্যক্তিগত profile fields দেখানো হয় না।
- Admin claim তৈরি/বাতিলের জন্য trusted server/Admin SDK environment ব্যবহার করতে হবে; browser থেকে claim সেট করা যাবে না।

## সীমাবদ্ধতা ও পরবর্তী production কাজ
- Disease breakdown হলো latest 100 scans-এর sample, full historical aggregate নয়। বড় production deployment-এ trusted backend/Cloud Function দিয়ে transactional aggregate counters বা scheduled summary collection রাখা উত্তম।
- Scan search বর্তমানে শুধু loaded page-এর মধ্যে কাজ করে; global search নয়।
- Admin panel-এ user management, role changes, scan deletion, CSV export বা image viewing ইচ্ছাকৃতভাবে যোগ করা হয়নি—এসবের জন্য audit log, stricter authorization, confirmation flow ও least-privilege design দরকার।
- Firebase count aggregation Firestore Rules ও billing/usage-এর অধীন; production dataset-এ query cost এবং admin read permissions যাচাই করতে হবে।
- Full `pnpm build`, browser QA, Firebase Emulator tests এবং live project tests এই পরিবেশে dependency/network access ছাড়া চালানো সম্ভব হয়নি। তাই এগুলো সফল হয়েছে বলে দাবি করা হচ্ছে না।
