// Fixed server-side catalogue. Index = physical court number minus one, never
// the order of the directory response. The final room in each club is single.
export const mirrorStations = Object.freeze({
  Zavidovo: Object.freeze({
    studio: '35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9',
    rooms: Object.freeze([
      '82bae79d-8df6-4690-a8af-41264f0b7117',
      'fd26d911-f11b-42dc-8704-3afe603bc48f',
      '2da33138-e1a0-4dee-b3ae-1fc174a69ff4',
      '3b701f77-7c04-405f-b583-bbf9aae76609',
      '1779c4a4-fd48-477f-bd2d-25706611172e',
      '7240febc-d242-4735-b90c-8c8770d842fc'
    ]),
    master: '26c3e2b0-0269-4404-9a42-037d5d218a2b',
    rentals: Object.freeze({
      panoramic: '24e07dde-f232-4a5a-a030-24813b1b81f7',
      single: '2618226d-2478-4b4a-9018-631416c7c66e'
    }),
    open: 660, close: 1380
  }),
  Lyubertsy: Object.freeze({
    studio: '0ee051b1-53e2-443f-941c-9168e7b22245',
    rooms: Object.freeze([
      '2e3af6cc-d6e9-48db-883d-c9e9b42cd25e',
      'd5e2e6de-8573-47b1-a0e3-b7d202311e15',
      'e8eda3c4-4245-43cc-a9b6-178dc7594076',
      '7f01b753-c797-4bf6-ae32-44811aa68422',
      '0132deb3-a984-4062-be26-e272efbddf55',
      'fae21a4f-6552-4ce4-8a9b-8a54eb8390ef',
      '9a843cdf-89f4-47a3-96ad-54e7e2d50014'
    ]),
    master: 'fc65ba81-6fab-404f-996a-3046a661503e',
    rentals: Object.freeze({
      panoramic: '69bbd3fd-9360-450d-8275-6d8fdc5768e7',
      single: 'a9407bf2-1494-447a-afd0-707203f42ca3'
    }),
    open: 420, close: 1440
  })
});
export type MirrorStation = keyof typeof mirrorStations;
export function isMirrorCourt(id:string, station:MirrorStation) {
  return /^court-[1-7]$/.test(id) && Number(id.slice(-1)) <= mirrorStations[station].rooms.length;
}
