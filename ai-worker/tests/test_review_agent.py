from agents.review_agent import sanitize

RECORD = {
    "classification": {"event_type": "DIVIDENDO"},
    "fields": {
        "payment_date": {"status": "EXTRACTED", "value": "2026-07-10"},
        "ex_date": {"status": "EXTRACTED", "value": "2026-07-16"},
        "ratio": {"status": "NOT_APPLICABLE", "value": None},
    },
}


def test_keeps_valid_corrections():
    out = sanitize({"reply": "ok", "action": "correct", "corrections": [{"field": "payment_date", "value": "17/07/2026"}],
                    "justification": "Issuer confirmed by phone"}, RECORD)
    assert out["action"] == "correct"
    assert out["corrections"] == [{"field": "payment_date", "value": "17/07/2026"}]


def test_drops_unknown_not_applicable_and_unparseable_values():
    out = sanitize({"reply": "", "action": "correct", "justification": "x", "corrections": [
        {"field": "foo", "value": "1"},
        {"field": "ratio", "value": "10:1"},
        {"field": "payment_date", "value": "next week"},
    ]}, RECORD)
    assert out["action"] == "none" and out["corrections"] == []
    assert "unknown field 'foo'" in out["reply"] and "ratio" in out["reply"] and "not a valid payment_date" in out["reply"]


def test_approve_and_reject_carry_no_corrections():
    out = sanitize({"reply": "Approving", "action": "approve", "corrections": [{"field": "ex_date", "value": "16/07/2026"}],
                    "justification": "Pending date accepted"}, RECORD)
    assert out["action"] == "approve" and out["corrections"] == []


def test_event_type_correction_allowed_and_bad_action_becomes_none():
    out = sanitize({"reply": "", "action": "correct", "corrections": [{"field": "event_type", "value": "JCP"}],
                    "justification": "Body says JCP"}, RECORD)
    assert out["corrections"] == [{"field": "event_type", "value": "JCP"}]
    assert sanitize({"reply": "", "action": "delete", "corrections": [], "justification": ""}, RECORD)["action"] == "none"
