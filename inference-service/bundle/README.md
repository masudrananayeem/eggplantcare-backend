Put the frozen bundle exported by model-export/export_app_bundle.py here (or set HF_BUNDLE_REPO instead):

    model_manifest.json
    mobilenet_v3_small.onnx
    efficientnet_b0.onnx
    convnext_tiny.onnx
    parity/            (parity_reference.csv + 20–40 public-dataset images)

For a plumbing test only: `python tools/make_dummy_bundle.py bundle` and run with ALLOW_DUMMY_BUNDLE=1.
