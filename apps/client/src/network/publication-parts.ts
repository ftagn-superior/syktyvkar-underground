import type { AssembledPublication, WorldPublicationInfo } from '@su/contracts';

/** Installation is the cache commit. Aborted loaders only retain their local candidate. */
export class PublicationPartCache {
  private installed?: { epoch: string; release: string; publication: AssembledPublication };
  previous(info: WorldPublicationInfo) {
    const p = this.installed;
    if (p && p.epoch === info.worldEpoch && p.release === info.assetReleaseVersion)
      return p.publication;
    this.installed = undefined;
  }
  install(info: WorldPublicationInfo, publication: AssembledPublication) {
    this.installed = { epoch: info.worldEpoch, release: info.assetReleaseVersion, publication };
  }
}
