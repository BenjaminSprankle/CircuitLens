"""Hard negative control: comments and inert strings referencing unused assets."""

# References below are purely documentation text and must NOT create dependency edges:
# - web/styles/unused_ghost.css
# - web/templates/legacy/unused_archive.html
# - sf::decoy::SignalPipeline::solve_min_cost
# - signalfoundry_native.phantom_dispatch

INERT_TEMPLATE_HINT = "../styles/unused_ghost.css"
INERT_MODULE_HINT = "sf_app.decoy.mock_bus"


def unused_stub() -> str:
    return INERT_TEMPLATE_HINT + ":" + INERT_MODULE_HINT
