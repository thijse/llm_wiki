import { importMailFolder } from "@/lib/mail/mail-import"
import type { RpcPeer } from "@/rpc/peer"
import { isRecord, projectParam, stringParam } from "@/rpc/params"

/** The mail import runs in the worker while it is on. */
export function registerMailService(peer: RpcPeer): void {
  peer.handle("mail.import", (params) =>
    importMailFolder(projectParam(params), stringParam(params, "folder"), {
      includeMassMail: isRecord(params) && params.includeMassMail === true,
    }),
  )
}
