---
'@vespenelabs/pipeline-view': patch
---

`diagram.patch()` no longer throws "Commit or cancel the active preview before update()" when it runs during a drag, rotate or resize. The diagram keeps the newest patched model and applies it when the preview commits or is cancelled, after the gesture's own result. Only the fields that the host changed since the gesture started are applied, so the gesture and the host's newer data both survive. If both changed the same field of the same item, the host's value wins. This fixes `<PipelineView>` with a controlled `model` that changes during a gesture, for example a model that carries live data.
