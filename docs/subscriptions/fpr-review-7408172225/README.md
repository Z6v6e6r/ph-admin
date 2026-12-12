# FPR candidate from report 7408172225

Review snapshot. Production installation and policy publication are on hold.

- CUP D1 source is pinned at `d8619c688354ed9a0b06593801edd7add8bb853b` on serving base `bec3001c07f7fb450e7f0fb4c5ee0498ae85456c`.
- LK1 D2 is the exact forward and inverse source patch for four Node-RED functions. The manifest binds both sets of function bodies and the complete graph hashes. The forward patch applies to bodies extracted from the pinned input graph under `nodes/`. The inverse restores those input bodies. The captured production graph stays in operator custody.
- D0 is proposed v3 `NEW_ONLY`. Its policy digest is `sha256:0670b41806a9e48331eb3bc579e151eae0814cdb1bf31d2d8d90a60272f48d25`. The report records its preview artifact SHA-256 as `a4d75ac660721b3d88ccb2d19ee195bfcbbf65ae03cf53502ffde886daf77943`. Only `viva:direction:7291:type:839` is in the executable FPR preview scope.

B21 remains the sole pricing and usage authority for Resident Day, including the first included visit and the subsequent 50% price. LK1 still reaches the B21 route first for `7291:839`. The shared selector cannot select an owner by itself. A future integration needs an authoritative server-side owner for the exact event, consistent across quote, booking and continuation. Existing B21 operations must stay with B21. CUP also needs to return the actual `fprBookingGate` and enforce atomic admission for an independently eligible FPR event.

The retained D2 reader accepts previously saved FPR bindings while new admission is closed. Returning to the original graph would lose that compatibility. Runtime qualification still requires an admitted launcher and worker tuple plus recovery of existing bindings.

The archive referenced by report 7408172225 has SHA-256 `38b8e696e8098627376801dd615a177a6a2b55e5d02ef38f4ce60c9338be12a2`. The patch and manifest in this directory match that archive byte for byte.
