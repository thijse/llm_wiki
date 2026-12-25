// Runs recorded by workflow code under test stay in the run store: no runs.json writes that would
// show up in tests that count file writes. Tests of the run ledger create their own.
import { setRunOwner } from "@/lib/window-runs"

setRunOwner({ apply: async () => undefined, list: async () => [], stop: async () => false })
