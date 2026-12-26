"""Decoy Python module: strings/comments must never create false cross-language links."""

FAKE_TEMPLATE_HINT = "web/unused_page.html"
FAKE_JS_HINT = "web/js/decoy_script.js"


def decoy_helper():
    # pulse_native.compute_rms is only a comment decoy here
    return FAKE_TEMPLATE_HINT
