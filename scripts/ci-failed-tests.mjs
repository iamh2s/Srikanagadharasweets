// GitHub shows a job's log only after sign-in, but annotations are public: a red run names its test for everybody.
// Used by security.yml beside the normal reporter; it prints nothing when all tests pass.
const text = value => String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const property = value => text(value).replace(/:/g, '%3A').replace(/,/g, '%2C')
export default async function* failedTests(source) {
  for await (const { type, data } of source) {
    const error = data?.details?.error
    if (type !== 'test:fail' || error?.failureType === 'subtestsFailed') continue
    yield `::error title=${property('Failed test: ' + data.name)}::${text(((error?.cause?.message ?? error?.message ?? 'no message') + '\n' + (data.file ?? '') + ':' + (data.line ?? '')).slice(0, 900))}\n`
  }
}
