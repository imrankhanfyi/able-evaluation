import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { setEmbeddedData, hasPlaceholderOnly, EmbedTagMissingError, EMBED_PLACEHOLDER } from '../src/shared/dashboard-embed';
import { parsePipelineArgs } from '../src/shared/pipeline-args';

// Pulse 119 (items 18 / 31(e)): the served index.html carries only the
// placeholder; embedding is opt-in. Both directions of the tag gate are tested:
// a gate that only refuses would pass broken shut.
const OPEN = '<script id="embedded-data" type="application/json">';
const page = (body: string) => `<html><head></head><body>${OPEN}${body}</script><div id="root"></div></body></html>`;

describe('dashboard embed (Pulse 119)', () => {
  it('refuses when the embedded-data tag is absent', () => {
    assert.throws(() => setEmbeddedData('<html><body>no tag</body></html>', null), EmbedTagMissingError);
    assert.throws(() => setEmbeddedData('<html><body>no tag</body></html>', '{"a":1}'), EmbedTagMissingError);
  });

  it('proceeds on a placeholder page and leaves it byte-identical when not embedding', () => {
    const html = page(EMBED_PLACEHOLDER);
    assert.equal(setEmbeddedData(html, null), html);
    assert.ok(hasPlaceholderOnly(html));
  });

  it('strips a previously embedded blob back to the placeholder when not embedding (the served build)', () => {
    const out = setEmbeddedData(page('{"results":[1,2,3]}'), null);
    assert.equal(out, page(EMBED_PLACEHOLDER));
    assert.ok(hasPlaceholderOnly(out));
  });

  it('embeds with --embed semantics, escaping </script> inside the data', () => {
    const out = setEmbeddedData(page(EMBED_PLACEHOLDER), ' {"t":"a</script>b"}\n');
    assert.equal(out, page('{"t":"a<\\/script>b"}'));
    assert.ok(!hasPlaceholderOnly(out));
  });

  it('parsePipelineArgs: --embed is opt-in', () => {
    assert.equal(parsePipelineArgs(['--live', '--publish']).embed, false);
    assert.equal(parsePipelineArgs(['--live', '--publish', '--embed']).embed, true);
    assert.equal(parsePipelineArgs(['--embed']).error, undefined);
  });
});
