# WOW Voice Bot Free

A no-build voice assistant for S J Real-estate Company's Whispers of the Wind project. One Express server serves the static browser app and proxies chat requests to Groq.

## Requirements

- Node.js 18 or newer
- A [Groq API key](https://console.groq.com/keys)
- A browser with Web Speech API support (Chrome or Edge recommended)

## Configuration

Install dependencies:

```powershell
npm install
```

Copy the environment template:

```powershell
Copy-Item .env.example .env
```

Add your key to `.env`:

```env
GROQ_API_KEY=gsk_your_key_here
ENABLE_WEB_SEARCH=false
GROQ_MODEL=openai/gpt-oss-20b
GROQ_FALLBACK_MODEL=qwen/qwen3.6-27b
```

Set `ENABLE_WEB_SEARCH=true` only if you want requests for current alternative properties to use Groq Compound Mini's built-in web search. Groq bills built-in search separately, so check your account limits first.

Never commit `.env`. It is already excluded by `.gitignore`.

## Option 1: Run locally and share with ngrok

Start the app:

```powershell
npm start
```

Open <http://localhost:3000>. The frontend and `/chat` API both run on port 3000.

To share the running app, install and authenticate [ngrok](https://ngrok.com/download), then open another terminal and run:

```powershell
ngrok http 3000
```

Share the HTTPS forwarding URL printed by ngrok. The ngrok free plan provides an assigned development domain and has usage limits; see the [official free-plan limits](https://ngrok.com/docs/pricing-limits/free-plan-limits/).

Anyone with the public URL can use the bot and consume your Groq quota. Stop ngrok when you no longer need the public link.

## Option 2: Deploy on Render's free web-service tier

1. Push this project to a GitHub, GitLab, or Bitbucket repository. Confirm that `.env` is not committed.
2. In the [Render dashboard](https://dashboard.render.com/), choose **New > Web Service** and connect the repository.
3. Set the runtime to **Node** and choose the **Free** instance type.
4. Use `npm install` as the build command.
5. Use `npm start` as the start command.
6. Add a secret environment variable named `GROQ_API_KEY` containing your real Groq key.
7. Create the service and open its generated `onrender.com` URL after deployment completes.

The server reads Render's `PORT` environment variable automatically and binds to `0.0.0.0`. See Render's [Node/Express deployment guide](https://render.com/docs/deploy-node-express-app) and [free-service documentation](https://render.com/docs/free).

Render free web services spin down after inactivity and use an ephemeral filesystem. Consequently, `leads.jsonl` can be lost after a restart, spin-down, or redeploy. Use an external database or storage service before relying on lead records in a deployed environment.

## Lead and follow-up records

- `leads.jsonl` stores qualification outcomes.
- `followups.jsonl` stores callbacks only after a specific time and contact number are confirmed.
- `calls.jsonl` stores each customer statement, detected question, and assistant reply with a conversation ID.

These files are created in the project root and excluded from Git. Open <http://localhost:3000/leads.html> or click **Open customer sheet** in the app to search the records and export CSV. For privacy, the sheet API rejects requests forwarded through ngrok or Render and is available only through direct localhost access.

The records form a local scheduling queue, not an automatic phone dialer. Connect a telephony provider such as Vapi, Retell, or Twilio before using queued records to place outbound calls.

## Project structure

```text
wow-voice-bot-free/
├── public/
│   ├── index.html
│   └── app.js
├── prompts/
│   └── system-prompt.md
├── .env.example
├── package.json
├── server.js
└── README.md
```
