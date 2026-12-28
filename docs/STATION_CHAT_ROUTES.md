# LK2 station routing

Only the authenticated station bridge selects the Academy web connector for
`bratislavskaya`, `kantemirovskaya`, `novatorskaya` and `sevastopolskaya`.
Other canonical station keys use the regular web connector. A dialog belongs
to one viewer and one station. Existing station and connector restrictions still
apply. Client-supplied names and the most recently viewed station cannot switch
the destination. A reply is read from the same web history without an outbox.

Before enablement, verify the dedicated LK2 directory in both directions and
check stored LK2 station dialogs for conflicting connector assignments, including
any earlier Academy keys on regular web. Stop on conflicts and plan a separate
history migration. No automatic rewriting or reassignment is safe. Confirm the
existing operator scopes for each key. Test a return to the first station after
replying in reverse order, a second viewer, replay and history after reload.
Disable station chat before rollback and retain the directory and all history.
