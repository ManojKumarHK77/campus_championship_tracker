# Campus Championship Tracker

A responsive front-end website for managing the Campus Games 2026 inter-department sports championship.

## Included features

- Overview dashboard and department directory (8 departments)
- Six knockout sports: Volleyball, Kabaddi, Cricket, Kho-Kho, Football and Tug of War
- Automatic quarter-final → semi-final → grand-final progression
- Match score validation, explicit result saving via **Save Result**, winner/runner-up display and editable saved results
- Ten Athletics track-and-field events with 1st, 2nd and 3rd place entries
- Automatic department leaderboard and saved-results history
- Admin dashboard with match/event statistics
- JSON export and import for backing up and restoring results
- Responsive desktop and mobile layout
- Browser-local result persistence using `localStorage`

## Run the website

1. Extract the ZIP file.
2. Keep `index.html`, `style.css` and `script.js` in the same folder.
3. Open `index.html` in a modern browser (Chrome, Edge or Firefox).
4. Choose **Student Login** (enter your name to view all scores, winners, results, and leaderboard in read-only mode) or **Admin Login** (enter the admin password to unlock editing).
5. In **Admin Mode**, open any sport to enter scores and click **Save Result**, customize the 8 team names or Quarter Final schedules under **Admin Dashboard**, or update the admin password.

**Default Admin Password:** `Admin@2026` (can be changed inside **Admin Dashboard → Admin Password**)

## Important deployment note

This delivery is a complete working front-end project. Results are stored in the browser that is being used. They do not automatically synchronize between different computers or users. The included PIN is a demonstration gate only; it is not secure authentication. For a real public college website with multiple administrators and shared live results, connect the front end to a server-side API, database, and secure authentication before deployment.

## Backup and restore

Open **Admin Dashboard → Data management**. Use **Export backup** to download a JSON backup. Use **Import backup** to restore a previously exported tracker backup.

## Project files

- `index.html` — website structure and pages
- `style.css` — responsive visual design
- `script.js` — tournament engine, result storage, leaderboard and admin features
