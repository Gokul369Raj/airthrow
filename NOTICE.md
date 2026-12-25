# Notices

Batchit's own source code is licensed under the MIT License (see `LICENSE`). The following third-party components and assets keep their own licenses and terms.

## Runtime and build dependencies

- [React](https://react.dev/) and React DOM — MIT
- [Vite](https://vite.dev/) and `@vitejs/plugin-react` — MIT
- [ws](https://github.com/websockets/ws) — MIT
- [ioredis](https://github.com/redis/ioredis) — MIT
- [qrcode](https://github.com/soldair/node-qrcode) — MIT
- [jsQR](https://github.com/cozmo/jsQR) — Apache-2.0
- [fflate](https://github.com/101arrowz/fflate) — MIT
- [@noble/hashes](https://github.com/paulmillr/noble-hashes) — MIT
- [lucide-react](https://lucide.dev/) — ISC
- [Inter](https://rsms.me/inter/) via `@fontsource/inter` — SIL Open Font License 1.1
- [Playwright](https://playwright.dev/) — Apache-2.0

Full license texts for bundled frontend dependencies are retained in their original packages. Dependency versions are pinned in `package.json`.

## Design and research

- Interface direction was guided by the MIT-licensed [apple-design-skill](https://github.com/dickwu/apple-design-skill) by Peilin Wu; no Apple SF Pro font files are redistributed. The stylesheet prefers the system SF stack and falls back to bundled Inter.
- [PairDrop](https://github.com/schlagmichdoch/PairDrop) and [Snapdrop](https://github.com/SnapDrop/snapdrop) are GPL-3.0 projects that were studied for instant-request, room and pairing interaction patterns. No upstream code is copied or bundled.

## Artwork

- The 18 circular device badge drawings under `public/badges/` are from the **Badge Strip Footer** component by `@kedhareswer` (Bunkum Studio), published on 21st.dev and served from `kedhar-components.pages.dev`. Only the badge drawings are bundled; the footer component and its fonts are not used.
- The Batchit speech-bubble mark (`public/batchit-icon.svg`) and the legacy AirThrow "A" mark/assets (`public/airthrow-*`, `public/apple-touch-icon.png`) are original project artwork.
- Screenshots in `docs/screenshots/` are captures of the live Batchit interface at `https://airthrow-chi.vercel.app/`.

## Trademarks

Apple, AirDrop, Android, Windows, iOS and other names are trademarks of their respective owners. Batchit is not affiliated with or endorsed by Apple or any other company mentioned in the documentation; comparisons are for descriptive purposes only.
