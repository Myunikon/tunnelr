# opencode-ku — **Tunnelr**

Proyek pribadi untuk layer "unlimited" OpenCode buatan sendiri. Layer network-nya berbrand **Tunnelr**: command `/tunnelr` (alias `/network`), plugin id `tunnelr`, data dir `~/.config/opencode/tunnelr`.
Fokus: **egress app-scoped** (hanya traffic model OpenCode→9router yang dipengaruhi),
bukan mengubah proxy seluruh sistem.

## Layer network (`tunnelr`)

Plugin terpasang **global** di `~/.config/opencode/plugins/tunnelr/` —
dimuat otomatis oleh OpenCode di **semua proyek/sesi** (termasuk OpenChamber yang
menjalankan OpenCode terkelola). Data & helper bersama di
`~/.config/opencode/tunnelr/` (state + tools/bin + manifest), jadi
setup WARP/Tor cukup sekali untuk semua proyek. Mode:

| Mode | Mekanisme | Exit proxy 9router |
|------|-----------|--------------------|
| `direct` (default) | tanpa proxy tambahan | nonaktif |
| `warp` | Cloudflare WARP userspace: `wgcf` (identitas baru) + `wireproxy` (HTTP proxy) | `http://127.0.0.1:25344` |
| `tor` | Tor Expert Bundle 16.0.4 headless (`tor/tor.exe`, torrc digenerate plugin) | `socks5h://127.0.0.1:9050` |

Routing diterapkan ke **9router** via `PATCH /api/settings`
(`outboundProxyEnabled`, `outboundProxyUrl`, `outboundNoProxy`) — jadi hanya
traffic provider OpenCode yang lewat WARP/Tor, bukan seluruh sistem.
Gagal-tertutup: mode dianggap aktif hanya setelah exit IP terverifikasi
(`warp=on` via Cloudflare trace / `IsTor:true`).

### Perintah (ketik di sesi OpenCode folder ini)

- `/tunnelr status` — mode, exit IP, hitungan rotasi
- `/tunnelr data` — doctor: helper terpasang/belum + SHA-256 OK, state, status live 9router
- `/tunnelr setup warp` / `/tunnelr setup tor` — instal helper (download pinned + verifikasi SHA-256, **butuh persetujuan eksplisit karena ada download**) lalu aktifkan
- `/tunnelr on [warp|tor]` — aktifkan mode
- `/tunnelr rotate` — rotasi identitas egress (WARP baru / circuit Tor baru)
- `/tunnelr off` — kembali ke `direct`

### Auto-rotate

Hook `retry` plugin: kalau error provider mirip rate-limit (429 / "quota" /
"limit exceeded" dll):

- error limit terdeteksi → rotasi identitas WARP/Tor lalu retry **sekali** (`retry:true, delay:4000`)
- dedupe per sesi: kalau sesi itu sudah me-rotasi dalam 30 detik terakhir → `retry:false` (maks 1 rotated retry per request; hook bisa dulu melihat `attempt=2` untuk `provider.free-limit` karena OpenCode sudah retry internal)
- error non-limit & non-proxy → policy default OpenCode tidak diganggu; error proxy-ish (`502/503/504`, `ECONNREFUSED`, `fetch failed`, dll) → self-heal + retry (lihat **Self-heal** di bawah)
- cap **30 rotasi/jam** (terpersist di `~/.config/opencode/tunnelr/network/state.json`), IP lama dicatat sebagai *burned IPs*
- auto-rotate **tidak** download helper; kalau helper belum ada, fail-open (retry tanpa rotasi)

### Self-heal

Helper *detached* bisa mati diam-diam (restart/sleep mesin, pembersihan proses
sesi). Plugin menanganinya tanpa perintah manual:

- **Saat plugin load**: kalau mode tersimpan bukan `direct` tapi port helper-nya
  tidak listen → helper di-restart otomatis (`reason=autoload-heal`, tanpa download).
- **Hook `retry`**: error proxy-ish (`502/503/504`, `ECONNREFUSED`, `ETIMEDOUT`,
  `socket hang up`, `fetch failed`, `proxy`) → cek hidup-mati helper; kalau mati →
  restart (`reason=auto-heal`) lalu `retry:true, delay:3000`.
- **`/tunnelr status` jujur**: tambah baris `helper: running (port N listening)` atau
  `helper: NOT running — state is stale` — cek port listen nyata, bukan pid.
- **Verify WARP retry 3×** (jeda 3 dtk): handshake WARP identitas baru bisa lambat,
  jadi `on warp` tidak gagal hanya karena tunnel establishment telat.
- Rotasi yang gagal **membunuh helper yang dibarukannya** (`stopTracked`) agar tidak
  ada wireproxy/tor yatim.

### Jujur soal "unlimited"

Rotasi hanya membantu untuk **free pool anonim yang terikat IP**. Kuota yang
terikat **akun/API key** tidak berubah oleh rotasi IP. Catatan terverifikasi
(2026-12-27): `9router/oc/deepseek-v4.1-flash-free` sering 429/502 bahkan
setelah rotasi (limitnya bukan murni IP-bound), sedangkan
`9router/100millionseek/deepseek-v4.1-flash-free` stabil 200 via WARP —
itulah sebabnya model default proyek diarah ke sana.

## File penting

- `opencode.json` — config proyek (model default `9router/100millionseek/deepseek-v4.1-flash-free`)
- `~/.config/opencode/plugins/tunnelr/index.js` — plugin **global** (mode, rotate, verify, command, hook)
- `~/.config/opencode/tunnelr/tools/manifest.json` — pinned helper downloads (URL + SHA-256)
- `~/.config/opencode/tunnelr/network/state.json` — state runtime bersama (mode, rotations, burnedIps)
- `~/.config/opencode/tunnelr/tools/bin/` — binary helper bersama (wireproxy/wgcf/tor)
- `plugin/tunnelr/` — **sumber plugin di repo**; setelah edit, salin ulang ke
  lokasi global di atas (file yang sama: `index.js` + `package.json`)

## Cara uji coba

Helper wgcf/wireproxy/tor **sudah terpasang & terverifikasi** di proyek ini
(`.opencode/tools/bin/`). Untuk sesi baru:

1. Buka sesi OpenCode **baru** di folder ini (`C:\Users\Nitro\projects\opencode-ku`).
2. `/tunnelr data` → lihat status helper + state + 9router live.
3. `/tunnelr setup warp` (atau `/tunnelr on warp`) → aktifkan, verifikasi `warp=on`.
4. `/tunnelr rotate` → pastikan exit IP berubah.
5. `/tunnelr off` → kembali direct (proxy 9router dimatikan).

Helper **tidak** di-bundel di git; hanya di-download saat `/tunnelr setup`/`on`
dengan version pin + SHA-256 dari `manifest.json` (`binSha256` = hash binary
sesudah extract, dipakai fast-path `ensureHelper` tanpa download ulang).

## Hasil uji terverifikasi (2026-12-27)

| Uji | Hasil |
|-----|-------|
| `/tunnelr setup warp` | OK 9.2s → exit `104.28.249.187`, `warp=on` |
| `/tunnelr rotate` (warp) | OK → IP baru `changed=true` |
| `/tunnelr setup tor` | OK 35.8s (download+extract+bootstrap) → `IsTor:true`, port 9050 |
| `/tunnelr rotate` (tor) | OK → circuit baru `192.42.116.109 → 192.42.116.114` |
| Model call via WARP/Tor (9router) | HTTP 200 |
| `/tunnelr off` | OK 0.3s → direct, `outboundProxyEnabled=false` |
| Auto-rotate hook (real `opencode run`, 429 `provider.free-limit`) | hook fire → rotate (`reason=limit`, `changed=true`) → retry → stop benar (`retry:false`) |
| `opencode run` end-to-end via WARP | **exit 0, reply "OK"** (model `100millionseek/deepseek-v4.1-flash-free`, 62s) |
| Plugin autoload OpenCode | terkonfirmasi di `opencode.log` (`loading plugin id=...tunnelr`), tanpa error |
| Self-heal E2E (2026-12-28) | `on warp` OK → `taskkill wireproxy` paksa → `/tunnelr status` jujur "NOT running" → mock 502 auto-heal + mock 429 rotate → state akhir `warp=on`, `lastError` cleared, 9router `outboundProxyEnabled=true` → `http://127.0.0.1:25344`, live trace `warp=on` |
| Promosi global (2026-12-28) | Plugin → `~/.config/opencode/plugins/tunnelr/`, data+helper bersama → `~/.config/opencode/tunnelr/` (state `warp` ter-migrasi, wireproxy PID waras). Mock dari folder dummy: `/tunnelr status` OK, dummy tidak terpolusi. `opencode run` dari proyek throwaway: exit 0 reply "OK", log menunjukkan run baru memuat plugin global. Server OpenChamber live: watcher hot-reload plugin global (run `1cf6573e`, 0 error). GET `/api/settings` (auth) konfirmasi `outboundProxyEnabled=true` → `http://127.0.0.1:25344` |