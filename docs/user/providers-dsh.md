# DeepSeek Harness

T3 Code can install the official DeepSeek Harness CLI on this Windows computer and run it as a local ACP provider. You do not need a separate Node.js install, a global `dsh` command, or a hand-written ACP command.

## Set up

1. Open **Settings → Providers → Add provider**.
2. Choose **DeepSeek Harness**.
3. Install the managed runtime if it is missing.
4. Sign in with a DeepSeek account, or configure an API key.

Account login opens the official Harness page on this computer. Finish login there, then return to T3 Code and refresh models.

The first time you choose an API key, T3 Code may copy one official key from the local development `dsh` directory. That directory stays read-only. Later key changes stay in T3 Code and are not written back.

## Use from a phone

Finish setup on the Windows host first. Then connect the official T3 Code mobile app through T3 Connect and pick the DeepSeek Harness model from the host. The phone does not install Harness or store the DeepSeek key.

## Troubleshooting

- **Not installed**: Use **Install** on the provider card. A failed download leaves the previous verified runtime in place.
- **Sign-in cancelled**: Start login again from the provider card.
- **API key rejected**: Save a new key. T3 Code does not fall back to the other sign-in method.
- **Remote setup**: Installation, login, and key changes must be done on the host computer.
