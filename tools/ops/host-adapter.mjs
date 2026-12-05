import { fetchCandidate } from './github-intake.mjs';
import { preflight } from './preflight.mjs';
import { snapshot, verifySnapshot } from './snapshot.mjs';

// port is a trusted host implementation, never a command or path from a release or SSH.
export function createHostAdapter({ config, token, port, fetchImpl, extract }) {
  let candidate;
  return {
    async fetchTrustedCandidate(runId, currentSequence) {
      const verified = await fetchCandidate({ config, token, runId, currentSequence, fetchImpl, extract });
      const m = verified.manifest;
      if (m.compatibility?.version !== 1 || !['verified', 'unverified'].includes(m.compatibility?.status) || m.contentRevision !== config.contentRevision || !config.allowedSchemaHashes?.includes(m.schema?.learning?.sourceSha256)) throw Error('unapproved compatibility or content');
      candidate = { ...verified, compatibility: 'verified' }; return candidate;
    },
    async verifyStaging(c) { return await port.verifyStagingEvidence(c) === true; },
    async preflight(c, environment) {
      await preflight({ image: c.image, registry: config.imageRepository, contractFile: config.contractFile, contentDir: config.contentDir, environment });
      if (await port.pullAndCheckSpace(c) !== true) throw Error('pull or disk preflight failed');
    },
    async stopAllAndConfirm(c) { return await port.stopAllAndConfirm(c) === true; },
    async backupAndVerify(c) {
      const destination = await port.allocateSnapshot(c); // unique, root-owned destination
      await snapshot({ source: config.stateDir, destination });
      await verifySnapshot(destination);
      return await port.encryptedOffsiteAndVerify(destination, c) === true;
    },
    async checkSchemaWithoutWrite(c) { return await port.checkSchemaWithoutWrite(c) === true; },
    async startAndSmoke(c) { return await port.startAndSmoke(c) === true; },
    async recordStagingEvidence(c) { return await port.recordStagingEvidence(c) === true; }
  };
}
