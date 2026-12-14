# Rev.3067 x64 static evidence (laboratory only)

Examined the user-provided executable without executing it. No proprietary executable, game files, disassembly or assets are included in this repository.

- Exact SHA-256: `7e777ababac64bf6ac8f7c1dc26d9d5776918312ec5441e0b88d596453f50dda`
- PE32+ x86-64, 5,124,096 bytes; timestamp 0x62dd255c (2022-07-24 10:56:28 UTC).
- Engine initialization function (RVA 0xac1e0 to 0xad079, as identified by the PE exception directory) publishes engine version 3067 (0xbfb), minimum support version 1103 (0x44f), save data version 1003 (0x3eb), and LLP64=1. Build-date string: Sun Jul 24 19:54:51 2022.
- The boot routine queries the graphics owner and publishes s.windowsfeaturelevel. The import table includes d3d11.dll / D3D11CreateDevice and D3DCOMPILER_47.dll.
- These metadata values agree with the reference's Rev.3083 x64 profile except engine version and build date.
- Unverified: native tag semantics, shader binding, glyph and screenshot geometry, cache layout, save serializer, loader rewinds, run modes and exit behavior. Matching the save version number does NOT prove native save compatibility.

The lab-only patch creates a distinct exact-hash candidate by borrowing the remaining Rev.3083 x64 fields as explicit hypotheses. It is disabled by default, requires a checkbox and uses a fresh in-memory store. No upstream authentication substitutions, authorization modifications or native code execution. No production import, runtime or library changes. If a legitimate authorization check cannot complete, stop rather than bypass it. Browser start and actual game behavior are not verified by synthetic tests.
