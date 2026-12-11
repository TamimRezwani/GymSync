# GymSync

A private gym planner for exactly two people. You both mark when you're free on a shared weekly timetable, one of you proposes a time, the other approves it, and the session lands on both of your plans.

No accounts, no cloud, no build step — just a small Node.js server that runs on your computer and saves everything in one local file.

## What it does

- **Shared week grid** — see your free time and your gym buddy's side by side.
- **Both-free suggestions** — overlapping hours are highlighted, so you can turn one into a request with a tap.
- **Propose → approve** — the other person gets the request in their inbox. Approving adds it to both of your planned sessions.
- **Planned sessions** — one clear list of everything you've locked in, with cancel buttons.
- **Two profiles only** — each with a 4–8 digit PIN, hashed before saving.
- **Feels like an app** — mobile-first design, bottom tabs, installable PWA, works offline for viewing the app shell.

## Run it

You need [Node.js](https://nodejs.org) 18 or newer. Then:

1. Open the `gym-sync` folder.
2. Double-click **`Start GymSync.bat`** (Windows), or run this in a terminal:

   ```bash
   cd gym-sync
   npm start
   ```

3. Leave the window open. It prints the addresses to use:

   ```
   On this computer   http://localhost:3000
   On your phones      http://192.168.1.23:3000
   ```

If Windows Defender asks about network access the first time, choose **Allow** — otherwise your phone won't be able to connect.

## Put it on both phones

1. Make sure both phones are on the **same Wi-Fi** as the computer running GymSync.
2. On the first phone, open the `http://192.168.x.x:3000` address from the server window and create your profile.
3. On the second phone, open the **same address** and create the second profile.
4. Optionally add it to your home screen:
   - **iPhone (Safari):** Share button → *Add to Home Screen*.
   - **Android (Chrome):** menu → *Add to Home screen* / *Install app*.

The app uses a service worker when served over HTTPS or localhost. Over plain Wi-Fi HTTP, installing still works via "Add to Home Screen" on most phones; the offline shell cache may not activate, but the live app works normally. For a full install experience remotely, put it behind HTTPS (see below).

## Using it

- **Week** — tap your own squares to mark free hours (06:00–23:00). Cyan dots are your buddy's hours; when you're both free the cell is split-coloured. Tap a **both free** chip to propose that slot.
- **Requests** — incoming requests have **Approve** and **Decline**. Outgoing requests can be cancelled while waiting. Pending requests expire automatically once their time passes.
- **Planned** — confirmed sessions, soonest first. Either person can cancel an upcoming session.
- **+ Propose** — pick any date and 30-minute window, even outside marked free time. A live hint shows whether you're both free.
- **Copy last week** — repeats your availability for the previous week onto the current one.

Both phones refresh every few seconds, so approvals appear without reloading.

## Your data

Everything lives in `gym-sync/data.json`:

- the two profiles (PINs are scrypt-hashed, never stored in plain text),
- both people's availability,
- every request and confirmed session.

A rolling backup is written to `data.backup.json` on each save. To back up, copy those two files somewhere safe. To start completely fresh, stop the server and delete `data.json` (this erases the profiles and timetable).

The server also keeps 30-day login cookies; logging out removes that session.

## Remote access

The default setup is for home Wi-Fi. If you want to use it when you're not on the same network:

- **[Tailscale](https://tailscale.com)** is the easiest option: install it on the computer and both phones, then open the computer's Tailscale IP with `:3000` on the phones. No port forwarding needed.
- Put it behind **HTTPS** with a reverse proxy such as Caddy or Cloudflare Tunnel if you want full PWA install and service-worker support from outside the house.
- If you expose it publicly, set `SECURE_COOKIES=1` when using HTTPS, and keep the server and Node.js updated.

### Free always-on VM (Oracle Cloud Always Free)

If the computer must stay off, the most reliable free option is an Oracle Cloud Always Free VM (one ARM-based `Standard.A1.Flex` instance with 4 OCPUs and 24 GB, or two AMD instances). Steps:

1. Create an Oracle Cloud account and go to **Compute → Instances → Create Instance**.
2. Choose the **Always Free** shape (Ampere A1.Flex, 1/4 OCPU, 24 GB; or the AMD equivalent), an **Ubuntu 22.04** image, and add your SSH public key to the security list.
3. Create the instance. When it is running, connect:
   `ssh -i your-key ubuntu@<instance-ip>`
4. Install Node 18:
   `curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -`
   `sudo apt-get install -y nodejs`
5. Copy the `gym-sync` folder to the VM (scp, or download the zip and unzip there).
6. On the VM, open the port in the Oracle security list (usually port `3000`, or choose another and set `PORT`).
7. Start the server from the `gym-sync` folder:
   `node server.js`
8. On your phones, open `http://<instance-ip>:3000`. Create the two profiles there.
9. The data (`gym-sync/data.json` and `data.backup.json`) lives on the VM. Back it up off the VM periodically if you want it somewhere else.

Note: the free VM spins no downtime, but the default Oracle Always Free tier is capped at low CPU/RAM; the app is small and single-threaded, so it fits comfortably.

## Configuration

| Variable         | Default   | Purpose                                            |
| ---------------- | --------- | -------------------------------------------------- |
| `PORT`           | `3000`    | Port to listen on.                                 |
| `HOST`           | `0.0.0.0` | Interface to bind. Use `127.0.0.1` for local-only. |
| `DATA_DIR`       | app folder| Folder for `data.json` / `data.backup.json`.       |
| `SECURE_COOKIES` | unset     | Set to `1` behind HTTPS to mark cookies Secure.    |

Example for a different port on Windows:

```bat
set PORT=3001 && node server.js
```

If the port is already in use, stop the other program or pick another port.

## Troubleshooting

- **Phone can't reach the address** — confirm both devices are on the same Wi-Fi (not a guest network), allow Node.js through Windows Firewall, and try the other printed IP.
- **"Port already in use"** — another GymSync window may already be running. Close it or use `PORT=3001`.
- **Wrong PIN** — after 10 failures from one device, login pauses for 10 minutes.
- **Forgot the PIN** — there is no reset email. Stop the server and edit or delete `data.json`; deleting it removes both profiles and the timetable.
- **Changes don't sync** — the computer must stay awake with the GymSync window open. Phones and computer must be able to reach each other.

## Project layout

```
gym-sync/
├─ server.js              Node server, API, auth, local JSON persistence
├─ Start GymSync.bat      Windows launcher
├─ public/
│  ├─ index.html          App shell
│  ├─ styles.css          Mobile-first design
│  ├─ js/core.js          Data, dates, API, polling, saving
│  ├─ js/ui-*.js          Week grid, requests, sheets, shared UI
│  ├─ js/actions.js       Events and actions
│  ├─ manifest.webmanifest
│  ├─ sw.js               Offline app-shell cache
│  └─ icons/
└─ data.json              Created on first run (not in version control)
```
