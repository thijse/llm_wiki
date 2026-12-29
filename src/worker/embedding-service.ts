/**
 * The worker's calls that rebuild the search index of page embeddings (number lists that describe
 * the meaning of each page) and report how far the rebuild has come.
 */
import { embedAllPages, subscribeEmbeddingReindexState, getEmbeddingReindexState } from "@/lib/embedding"
import { settings } from "@/ports"
import type { RpcPeer } from "@/rpc/peer"
import { stringParam } from "@/rpc/params"
import type { Publish } from "./ports"

/** Rebuilding the whole index embeds every page; on a large wiki that takes a while. */
export function registerEmbeddingService(peer: RpcPeer, publish: Publish): void {
  subscribeEmbeddingReindexState(() => publish("embedding.reindex", getEmbeddingReindexState()))
  peer.handle("embedding.reindex", (params) =>
    embedAllPages(stringParam(params, "projectPath"), settings().embeddingConfig, undefined, { clearExisting: true }),
  )
  peer.handle("embedding.reindexState", () => getEmbeddingReindexState())
}
