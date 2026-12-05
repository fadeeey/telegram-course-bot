// Call only with data fetched directly from GitHub using a root-controlled configuration.
export function verifyRelease({ config, run, artifact, manifest, currentSequence }) {
  const fail = () => { throw Error('untrusted release evidence'); };
  if (!config || !/^[\w.-]+\/[\w.-]+$/.test(config.repository) || !Number.isSafeInteger(config.workflowId) || !/^ghcr\.io\/[a-z0-9._/-]+$/.test(config.imageRepository) || !Number.isSafeInteger(currentSequence) || currentSequence < 0) fail();
  if (!Number.isSafeInteger(run?.id) || run.id < 1 || run.workflow_id !== config.workflowId || run.event !== 'push' || run.status !== 'completed' || run.conclusion !== 'success' || run.head_branch !== 'main' || run.repository?.full_name !== config.repository || run.head_repository?.full_name !== config.repository || !/^[a-f0-9]{40}$/.test(run.head_sha || '')) fail();
  if (!artifact || artifact.name !== 'runtime-candidate' || artifact.expired !== false || artifact.workflow_run?.id !== run.id || artifact.workflow_run?.head_sha !== run.head_sha) fail();
  if (!manifest || manifest.version !== 1 || manifest.repository !== config.repository || manifest.workflowRef !== `${config.repository}/.github/workflows/checks.yml@refs/heads/main` || manifest.runId !== run.id || manifest.sourceSha !== run.head_sha || manifest.platform !== config.platform || !Number.isSafeInteger(manifest.sequence) || manifest.sequence <= currentSequence || manifest.image !== `${config.imageRepository}@${manifest.digest}` || !/^sha256:[a-f0-9]{64}$/.test(manifest.digest || '') || !manifest.schema || !manifest.compatibility || !manifest.contentRevision) fail();
  return Object.freeze({ image: manifest.image, digest: manifest.digest, runId: run.id, sequence: manifest.sequence });
}
