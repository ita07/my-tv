<div align="center">

<img src="web/icons/icon-128.png" width="96" alt="My TV icon">

# My TV

**A desktop IPTV player for Windows that runs on your own computer.**<br>
Live TV, Movies and Series, with a programme guide, recordings, multiview and a parental PIN.

[![Download the latest release](https://img.shields.io/badge/Download-latest_release-ff7a3d?style=for-the-badge)](../../releases/latest)

[![CI](https://github.com/ita07/my-tv/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ita07/my-tv/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/ita07/my-tv)](https://github.com/ita07/my-tv/releases/latest)
![Windows 10 and 11](https://img.shields.io/badge/Windows-10_%7C_11-0078D6)
![Built with Rust and Tauri](https://img.shields.io/badge/built_with-Rust_%2B_Tauri-b7410e)
[![MIT license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

<img src="docs/screenshot.png" width="900" alt="My TV: categories, the channel list with what is on now, the player and the programme guide">

| 📡 **[Share a channel](#-share-a-channel-with-a-link)** | 📺 **[Cast to your TV](#-cast-to-your-tv)** |
| :---: | :---: |
| Send a link. They watch in a browser. | It plays on your TV over DLNA. No dongle. |

</div>

> [!NOTE]
> My TV ships no channels or content. You bring your own playlist (M3U link, Xtream login or file) and are responsible
> for having the right to use it. It is an independent open-source project, not affiliated with any IPTV service or app.

## 📡 Share a channel with a link

Press **Share** on a live channel and send the link. Whoever gets it watches in a normal browser: **no app, no account**.

<div align="center">

<img src="docs/share-dialog.png" width="420" alt="The Share this channel dialog: how many people, for how long, and a free Cloudflare link">

</div>

- **One connection to your provider**, however many people watch. You set the limit (1 to 50) and how long it lasts.
- **Works over the internet** through Cloudflare's free quick tunnel, with no account and no router setup. Install it
  once, and My TV starts and stops it for you:

  ```
  winget install Cloudflare.cloudflared
  ```

  Prefer ngrok or your own tunnel? Choose **My own tunnel address** and point it at port 8789.
- **Only that channel is exposed**, never the app, your playlist or your login.
- The **Sharing** tab shows who is watching and lets you stop a link. Live channels only, up to 4 at once.
- Each viewer uses about 6 Mbps of your upload speed for an HD channel.

> [!WARNING]
> Anyone with the link can watch until you stop it. Send it only to people you know, and share only what you have the
> right to share.

## 📺 Cast to your TV

Press **Cast to TV**, pick your TV, and the channel or movie plays on it over DLNA, with no dongle or TV app. Pause,
change channel or stop from My TV.

- The TV and the PC must be on the same network.
- TV not listed? Use **Add a TV by address** and type its IP address.
- Playback is tested on a Samsung 7 Series. Other TVs have not been tried.

> [!TIP]
> **"The TV did not answer"?** Set your Windows network to **Private** (Settings > Network & internet > your
> connection > Network profile type), then try again.

## 📱 Your phone as a remote

Pick what is on the TV from the sofa. The remote is a web page, so there is nothing to install on the phone.

1. In **Settings > Phone remote**, press **Turn on**. It is off until you do, and then stays on until you turn it off.
   While casting, open **Use your phone as a remote…** under the casting buttons instead, so that the cast goes on.
2. Scan the QR code with your phone. The phone and the PC must be on the same network.
3. Choose the TV, then tap something under **Favourites**, **Continue** (Continue watching) or **Search**. Pause,
   resume or stop from the same page.

- My TV has to be running on the PC. The phone uses the playlist that is active there.
- When the phone starts something, My TV stops its own playback, which frees that connection to your provider.
  Recordings, shared channels and anything the PC is casting to another TV carry on, and keep using theirs.
- The phone plays no video. It has no volume, seek, channel up/down, categories or programme guide, cannot change your
  favourites, playlists or settings, and does not work away from home.
- Categories locked with the PIN are not on the phone.
- TV not listed? Start a channel or film on the PC, choose **Cast to TV > Add a TV by address**, then press
  **Search again** on the phone. A TV added this way is forgotten when My TV restarts.
- Page does not open? Set your Windows network to **Private**. If the PC has other network addresses, they are under
  **Phone can't open it?** in **Settings > Phone remote**: try those too.

> [!WARNING]
> The remote uses plain HTTP. Someone who can watch the traffic on your Wi-Fi could copy its key, then see your
> favourites and what you have been watching, search your playlist and control what your TV plays.
> **Forget all phones** makes a copied key useless.

## 📥 Download

Get it from the **[Releases](../../releases/latest)** page:

| File | What you get |
| --- | --- |
| `My-TV_<version>_x64-setup.exe` | Installer for your user only, no administrator rights needed |
| `My-TV_<version>_x64-portable.exe` | Just the app. Nothing gets installed |

Needs 64-bit Windows 10 or 11 with the [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/),
which is usually there already.

> [!IMPORTANT]
> The files are not code-signed, so Windows SmartScreen may warn you. Click **More info**, then **Run anyway**.

## 🔧 Build it yourself

With Rust (MSVC toolchain) installed:

```
cargo install tauri-cli --version "^2" --locked
powershell -File tauri/scripts/package.ps1
```

The installer and the portable exe end up in `tauri/dist/`.

## 📄 License

[MIT](LICENSE). Third-party components: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
