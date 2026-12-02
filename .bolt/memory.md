# Project memory

## Product intent & audience

- Creative/production platform with multiple AI-assisted "studios" under one app.
- Core feature areas: Chat, Build Studio, Canvas Workflows, Motion Studio, Cinema Studio.
- Likely targeting creators/builders who want AI tooling for content and workflow generation.

## Brand personality & voice

- Casual, direct user communication style ("BRO", informal requests).
- Expected UI: production-grade, polished, "not cookie cutter" per global instructions.

## Visual design & UX direction

- Multi-studio architecture; navigation likely switches between distinct studio modules.
- Each studio is a substantial feature surface, not a toy demo.
- Production-quality visuals expected across all studio views.

## Decisions, constraints & rationale

- Cloned from GitHub repo `hemikaadhikari3-cell/HINANEWUDATE` as project baseline.
- Project builds cleanly without errors after clone/import.
- Database was already configured to match project expectations; no schema migration needed.
- A background "AI helper" service exists and was started; required for runtime AI features.
- Stack: Vite + React (JSX), Tailwind CSS, Lucide React icons; `@/` import alias to `src/`.
- Global `.bolt/prompt` instructions exist for UI quality, icons, and import paths — authoritative, not restated here.

## Open questions & assumptions

- App not yet click-tested in preview; each studio needs manual verification.
- User's next priority studio/feature is unknown.
- AI helper service stability and endpoint details not yet documented.
- Database type/provider and connection details not yet confirmed.
- Responsive/accessibility requirements for each studio not yet specified.