# AWKUM PWA class reminders

The production Express service processes a rolling queue in Pakistan time. Students, CRs and GRs get a 07:00 class-day summary and a reminder 30 minutes before the first active class. Overlapping windows produce one alert. Teachers keep their 07:30 summary. Free days and holidays have no due student jobs. A warm idle tick queries only the due-plan index. Daily queue maintenance and recipient checks use additional reads.

## Activation

1. Publish the local classhub-render branch to the existing AWKUM repository. Use its render.yaml in a Render Blueprint on the Free plan. The existing Firebase Hosting site serves the PWA.
2. In Render Environment, set FIREBASE_SERVICE_ACCOUNT_JSON to the complete server-side service account JSON for awku-mardan. Supply VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT (mailto followed by a colon and a monitored email address). Reuse the current key pair. Only for a first setup, run the local command below in a private terminal. Keep the private key out of chat, Git and frontend builds.

       node -e "console.log(require('web-push').generateVAPIDKeys())"

3. The Blueprint generates NOTIFICATION_CRON_SECRET. Keep it private. The three CLOUDINARY fields in the Blueprint support existing upload features. Confirm /api/ready succeeds and check the Admin scheduler diagnostics and Firestore indexes before enabling recurring deliveries.
4. Set VITE_RENDER_API_ORIGIN to the actual HTTPS Render service origin for the Firebase frontend build. Run npm run build and deploy only Hosting with firebase.static.json for project awku-mardan. Do not put any secrets in VITE variables.
5. In the installed PWA, sign in, allow phone notifications, enable schedule reminders and send a self-test. Close the app, confirm delivery and tap the notification. Use the admin simulation for a class day and a holiday before enabling the external schedule.
6. Configure one [cron-job.org](https://cron-job.org/en/) job. POST an empty JSON object to the Render origin plus /api/notifications/scheduler/tick with Content-Type application/json and X-Cron-Secret set to the generated value. Never put it in a URL. Run every minute for arbitrary class times. Restrict the hours in Asia/Karachi only if all reminders, retries and teacher alerts fit within those hours. The first tick builds the queue. A real tick can notify all due recipients.
7. Monitor failed requests, daily reads and push errors. [Render Free](https://render.com/docs/free) cold starts, quotas and device settings can delay delivery. Disable the external job to pause scheduled sends.

## Local verification

Run npm run lint and npm run build. Run the full test suite with the Firebase CLI and Java installed.

    firebase emulators:exec --only firestore --project demo-awkum-classhub "npm test"

The tests use simulated push endpoints. Push acceptance alone cannot verify a phone displayed a notification.
