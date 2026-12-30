import base64

import jwt
import pytest  # type: ignore[import]
from apiflask import APIFlask
from types import SimpleNamespace
from typing import Dict, Iterable
import json
from playground import routes_playground


class FakeBlob:
    """In-memory stand-in that mimics the Blob properties the routes interact with."""

    def __init__(
        self,
        name: str,
        metadata: Dict[str, str],
        data: bytes = b"",
        content_type: str = "application/octet-stream",
    ) -> None:
        self.name = name
        self.metadata = dict(metadata)
        self.data = data
        self.size = len(data)
        self.content_settings = SimpleNamespace(content_type=content_type)
        self.etag = "etag-0"


class FakeDownload:
    """Tiny helper mirroring BlobClient#download_blob() output."""

    def __init__(self, data: bytes) -> None:
        self._data = data

    def readall(self) -> bytes:
        return self._data


class FakeBlobClient:
    """Wrap a FakeBlob with the subset of BlobClient behavior the routes call."""

    def __init__(self, container: "FakeContainerClient", blob: FakeBlob) -> None:
        self._container = container
        self._blob = blob

    @property
    def url(self) -> str:
        return f"{self._container.url}/{self._blob.name}"

    def get_blob_properties(self) -> SimpleNamespace:
        return SimpleNamespace(
            metadata=dict(self._blob.metadata),
            content_settings=self._blob.content_settings,
            etag = self._blob.etag
        )

    def download_blob(self, max_concurrency: int = 1) -> FakeDownload:
        return FakeDownload(self._blob.data)

    def upload_blob(self, data:bytes, **kwargs) -> None:
        c = self._container
        c.upload_calls.append(kwargs)
        if c.conflicts_remaining > 0:
            c.conflicts_remaining -= 1
            self._blob.etag = f"etag-{len(c.upload_calls)}"
            raise routes_playground.ResourceModifiedError(message="Etag conflict")
        if(kwargs.get("match_condition") == routes_playground.MatchConditions.IfNotModified and kwargs.get("etag") != self._blob.etag):
            raise routes_playground.ResourceModifiedError(message="Etag conflict")
        self._blob.data = data
        self._blob.size = len(data)
        self._blob.metadata = dict(kwargs.get("metadata", self._blob.metadata))
        self._blob.etag = f"etag-w{len(c.upload_calls)}"

    def set_blob_metadata(self, metadata: Dict[str, str]) -> None:
        if getattr(self._container, "should_fail", False):
            raise routes_playground.AzureError("Simulated write failure")
        self._blob.metadata = dict(metadata)


class FakeContainerClient:
    """Container-level façade tracking blobs per-name similar to Azure."""

    def __init__(self, url: str) -> None:
        self.url = url
        self._blobs: Dict[str, FakeBlob] = {}
        self.should_fail = False
        self.conflicts_remaining = 0
        self.upload_calls = []

    def add_blob(self, blob: FakeBlob) -> None:
        self._blobs[blob.name] = blob

    def create_container(self) -> None:  # pragma: no cover - mirrors SDK surface
        return None

    def list_blobs(self, name_starts_with: str = "", include: Iterable[str] | None = None):
        # The production SDK accepts an ``include`` kwarg. The fake ignores the
        # value entirely but keeps the signature so route code can pass it.
        _ = include
        return [blob for name, blob in self._blobs.items() if name.startswith(name_starts_with)]

    def get_blob_client(self, name: str) -> FakeBlobClient:
        try:
            blob = self._blobs[name]
        except KeyError as exc:  # pragma: no cover - defensive
            raise routes_playground.ResourceNotFoundError(message="Blob not found") from exc
        return FakeBlobClient(self, blob)

    def get_blob(self, name: str) -> FakeBlob:
        return self._blobs[name]
    
    def conflict_once(self):
        self.conflicts_remaining = 1

@pytest.fixture
def api_headers(monkeypatch):
    """Return auth headers that satisfy the playground route decorators without AAD."""

    token = jwt.encode({"roles": ["chat"]}, "secret", algorithm="HS256")
    if isinstance(token, bytes):
        token = token.decode("utf-8")
    monkeypatch.setenv("SKIP_USER_VALIDATION", "true")
    return {
        "X-API-Key": token,
        "Authorization": "Bearer ignored",
    }


@pytest.fixture
def test_client():
    app = APIFlask(__name__)
    app.config["TESTING"] = True
    app.register_blueprint(routes_playground.api_playground, url_prefix="/api/playground")
    with app.test_client() as client:
        yield client


def _set_mock_clients(monkeypatch, container: FakeContainerClient):
    monkeypatch.setattr(routes_playground, "_get_container_client", lambda: container)
    monkeypatch.setattr(routes_playground, "_get_authenticated_oid", lambda: "user-123")


def test_delete_session_marks_metadata(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    blob_a = FakeBlob(
        "user-123/session-1.chat.json",
        {
            "sessionid": "session-1",
            "originalname": "session-1.chat.json",
            "uploadedat": "2023-01-01T00:00:00Z",
            "deleted": "false",
        },
        b"{}",
        "application/json",
    )
    blob_b = FakeBlob(
        "user-123/files/session-1/attachment.txt",
        {
            "sessionid": "session-1",
            "originalname": "attachment.txt",
            "uploadedat": "2023-01-02T00:00:00Z",
            "deleted": "false",
        },
        b"note",
        "text/plain",
    )
    other_session_blob = FakeBlob(
        "user-123/files/session-2/other.txt",
        {
            "sessionid": "session-2",
            "originalname": "other.txt",
            "uploadedat": "2023-01-03T00:00:00Z",
            "deleted": "false",
        },
        b"other",
        "text/plain",
    )
    for blob in (blob_a, blob_b, other_session_blob):
        container.add_blob(blob)

    _set_mock_clients(monkeypatch, container)

    response = test_client.delete("/api/playground/sessions/session-1", headers=api_headers)

    assert response.status_code == 200
    assert response.get_json() == {"deletedCount": 2}
    assert container.get_blob(blob_a.name).metadata["deleted"] == routes_playground.DELETED_FLAG_VALUE
    assert container.get_blob(blob_b.name).metadata["deleted"] == routes_playground.DELETED_FLAG_VALUE
    assert container.get_blob(other_session_blob.name).metadata["deleted"] == "false"


def test_delete_all_sessions_marks_all_user_blobs_deleted(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    user_blob_1 = FakeBlob(
        "user-123/session-1.chat.json",
        {
            "sessionid": "session-1",
            "originalname": "session-1.chat.json",
            "uploadedat": "2023-01-01T00:00:00Z",
            "deleted": "false",
            "category": "chat",
        },
        b"{}",
        "application/json",
    )
    user_blob_2 = FakeBlob(
        "user-123/session-2.chat.json",
        {
            "sessionid": "session-2",
            "originalname": "session-2.chat.json",
            "uploadedat": "2023-01-02T00:00:00Z",
            "deleted": "false",
            "category": "chat",
        },
        b"{}",
        "application/json",
    )
    other_user_blob = FakeBlob(
        "user-789/session-1.chat.json",
        {
            "sessionid": "session-1",
            "originalname": "session-1.chat.json",
            "uploadedat": "2023-01-01T00:00:00Z",
            "deleted": "false",
            "category": "chat",
        },
        b"{}",
        "application/json",
    )
    for blob in (user_blob_1, user_blob_2, other_user_blob):
        container.add_blob(blob)

    _set_mock_clients(monkeypatch, container)

    response = test_client.delete("/api/playground/sessions", headers=api_headers)

    assert response.status_code == 200
    assert response.get_json() == {"deletedCount": 2, "failed": [], "message": "Success"}
    assert container.get_blob(user_blob_1.name).metadata["deleted"] == routes_playground.DELETED_FLAG_VALUE
    assert container.get_blob(user_blob_2.name).metadata["deleted"] == routes_playground.DELETED_FLAG_VALUE
    assert container.get_blob(other_user_blob.name).metadata["deleted"] == "false"


def test_delete_all_sessions_handles_partial_failure(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    user_blob_1 = FakeBlob(
        "user-123/session-1.chat.json",
        {"sessionid": "session-1", "deleted": "false"},
    )
    container.add_blob(user_blob_1)
    
    _set_mock_clients(monkeypatch, container)
    
    # Force failure on the second set_blob_metadata call (though we only have one here, 
    # we can just set it to fail and expect a 207)
    container.should_fail = True

    response = test_client.delete("/api/playground/sessions", headers=api_headers)

    assert response.status_code == 207
    data = response.get_json()
    assert data["deletedCount"] == 0
    assert user_blob_1.name in data["failed"]
    assert "Bulk delete completed with errors" in data["message"]


def test_delete_all_sessions_returns_success_when_no_blobs(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    _set_mock_clients(monkeypatch, container)

    response = test_client.delete("/api/playground/sessions", headers=api_headers)

    assert response.status_code == 200
    assert response.get_json() == {"deletedCount": 0, "failed": [], "message": "Success"}


def test_delete_all_sessions_skips_already_deleted(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    user_blob_1 = FakeBlob(
        "user-123/session-1.chat.json",
        {"sessionid": "session-1", "deleted": routes_playground.DELETED_FLAG_VALUE},
    )
    user_blob_2 = FakeBlob(
        "user-123/session-2.chat.json",
        {"sessionid": "session-2", "deleted": "false"},
    )
    container.add_blob(user_blob_1)
    container.add_blob(user_blob_2)

    _set_mock_clients(monkeypatch, container)

    response = test_client.delete("/api/playground/sessions", headers=api_headers)

    assert response.status_code == 200
    data = response.get_json()
    assert data["deletedCount"] == 1
    assert data["failed"] == []
    assert container.get_blob(user_blob_2.name).metadata["deleted"] == routes_playground.DELETED_FLAG_VALUE


def test_delete_all_sessions_handles_large_blob_sets(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    num_blobs = 50
    for i in range(num_blobs):
        blob = FakeBlob(
            f"user-123/session-{i}.chat.json",
            {"sessionid": f"session-{i}", "deleted": "false"},
        )
        container.add_blob(blob)

    _set_mock_clients(monkeypatch, container)

    response = test_client.delete("/api/playground/sessions", headers=api_headers)

    assert response.status_code == 200
    data = response.get_json()
    assert data["deletedCount"] == num_blobs
    assert len(data["failed"]) == 0


def test_delete_session_returns_zero_when_no_matches(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    _set_mock_clients(monkeypatch, container)

    response = test_client.delete("/api/playground/sessions/missing", headers=api_headers)

    assert response.status_code == 200
    assert response.get_json() == {"deletedCount": 0}


def test_files_for_session_excludes_deleted(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    active_blob = FakeBlob(
        "user-123/files/session-1/a.txt",
        {
            "sessionid": "session-1",
            "originalname": "a.txt",
            "uploadedat": "2023-01-03T00:00:00Z",
            "deleted": "false",
            "category": "files",
        },
        b"content",
        "text/plain",
    )
    deleted_same_session = FakeBlob(
        "user-123/files/session-1/old.txt",
        {
            "sessionid": "session-1",
            "originalname": "old.txt",
            "uploadedat": "2023-01-01T00:00:00Z",
            "deleted": "true",
            "category": "files",
        },
        b"old",
        "text/plain",
    )
    deleted_other_session = FakeBlob(
        "user-123/files/session-2/b.txt",
        {
            "sessionid": "session-2",
            "originalname": "b.txt",
            "uploadedat": "2023-01-02T00:00:00Z",
            "deleted": "true",
            "category": "files",
        },
        b"other",
        "text/plain",
    )
    for blob in (active_blob, deleted_same_session, deleted_other_session):
        container.add_blob(blob)

    _set_mock_clients(monkeypatch, container)

    response = test_client.get(
        "/api/playground/files-for-session",
        query_string={"sessionId": "session-1"},
        headers=api_headers,
    )

    assert response.status_code == 200
    payload = response.get_json()
    assert len(payload["files"]) == 1
    assert payload["files"][0]["blobName"] == active_blob.name
    assert sorted(payload["deletedSessionIds"]) == ["session-2"]
    assert payload["sessionDeleted"] is False


def test_extract_file_text_rejects_deleted_blob(monkeypatch, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    deleted_blob = FakeBlob(
        "user-123/files/session-3/deleted.txt",
        {
            "sessionid": "session-3",
            "originalname": "deleted.txt",
            "uploadedat": "2023-01-04T00:00:00Z",
            "deleted": "true",
            "category": "files",
        },
        b"should not download",
        "text/plain",
    )
    container.add_blob(deleted_blob)

    monkeypatch.setattr(routes_playground, "_get_container_client", lambda: container)
    monkeypatch.setattr(routes_playground, "_resolve_optional_oid", lambda: ("user-123", None))
    monkeypatch.setattr(routes_playground, "_get_authenticated_oid", lambda: "user-123")

    response = test_client.post(
        "/api/playground/extract-file-text",
        json={"blobName": deleted_blob.name},
    )

    assert response.status_code == 404
    payload = response.get_json()
    assert payload["error"] == "File not found"


def test_rename_session_updates_metadata(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    blob_a = FakeBlob(
        "user-123/session-1.chat.json",
        {
            "sessionid": "session-1",
            "sessionname": "Old",
            "deleted": "false",
        },
        b"{}",
        "application/json",
    )
    blob_b = FakeBlob(
        "user-123/files/session-1/file.txt",
        {
            "sessionid": "session-1",
            "sessionname": "Old",
            "deleted": "false",
        },
        b"data",
        "text/plain",
    )
    other_session = FakeBlob(
        "user-123/files/session-2/a.txt",
        {
            "sessionid": "session-2",
            "sessionname": "Another",
            "deleted": "false",
        },
        b"data",
        "text/plain",
    )
    for blob in (blob_a, blob_b, other_session):
        container.add_blob(blob)

    _set_mock_clients(monkeypatch, container)

    response = test_client.post(
        "/api/playground/sessions/session-1/rename",
        headers=api_headers,
        json={"name": "Renamed Session"},
    )

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["updatedCount"] == 2
    assert payload.get("failed") == []
    assert container.get_blob(blob_a.name).metadata["sessionname"] == "Renamed Session"
    assert container.get_blob(blob_b.name).metadata["sessionname"] == "Renamed Session"
    assert container.get_blob(other_session.name).metadata["sessionname"] == "Another"


def test_rename_session_preserves_last_message_timestamp(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    archive = FakeBlob(
        "user-123/session-1.chat.json",
        {
            "sessionid": "session-1",
            "sessionname": "Old",
            "type": "chat-archive",
            "category": "chat",
            "uploadedat": "2023-01-01T00:00:00Z",
            "lastupdated": "2023-01-01T00:00:00Z",
            "lastmessageat": "2022-12-31T23:59:00.000Z",
            "deleted": "false",
        },
        b"{}",
        "application/json",
    )
    container.add_blob(archive)
    _set_mock_clients(monkeypatch, container)

    rename_response = test_client.post(
        "/api/playground/sessions/session-1/rename",
        headers=api_headers,
        json={"name": "Renamed Session"},
    )
    assert rename_response.status_code == 200

    response = test_client.get(
        "/api/playground/files-for-session",
        query_string={"sessionId": "session-1"},
        headers=api_headers,
    )

    assert response.status_code == 200
    file_payload = response.get_json()["files"][0]
    assert file_payload["lastMessageAt"] == "2022-12-31T23:59:00.000Z"
    assert file_payload["lastUpdated"] != "2023-01-01T00:00:00Z"


def test_rename_session_missing_returns_404(monkeypatch, api_headers, test_client):
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    _set_mock_clients(monkeypatch, container)

    response = test_client.post(
        "/api/playground/sessions/unknown/rename",
        headers=api_headers,
        json={"name": "Does Not Exist"},
    )

    assert response.status_code == 404
    payload = response.get_json()
    assert payload.get("failed") == []


"""Feedback Feature Tests"""
def test_merge_feedback_unreact_removes_only_matching_reaction():
    container = FakeContainerClient(
        "https://example.com/assistant-chat-files-v2",
    )

    feedback_blob = FakeBlob(
        "user-123/session-1.feedback.json",
        {
            "sessionid": "session-1",
            "category": "feedback",
            "type": "chat-feedback",
            "deleted": "false",
        },
        json.dumps(
            {
                "sessionId": "session-1",
                "feedback_responses": [
                    {
                        "messageId": "message-1",
                        "sessionId": "session-1",
                        "type": "reaction",
                        "positive": True,
                    },
                    {
                        "messageId": "message-1",
                        "sessionId": "session-1",
                        "type": "suggestion",
                        "description": "Keep this suggestion",
                    },
                    {
                        "messageId": "message-2",
                        "sessionId": "session-1",
                        "type": "reaction",
                        "positive": False,
                    },
                ],
            }
        ).encode("utf-8"),
        "application/json",
    )
    container.add_blob(feedback_blob)

    routes_playground._merge_feedback_entry(
        container,
        "user-123",
        "session-1",
        {
            "messageId": "message-1",
            "sessionId": "session-1",
            "type": "reaction",
            "positive": None,
        },
    )

    saved = json.loads(feedback_blob.data)
    responses = saved["feedback_responses"]

    assert {
        "sessionId": "session-1",
        "messageId": "message-1",
        "type": "suggestion",
        "description": "Keep this suggestion",
    } in responses

    assert {
        "messageId": "message-2",
        "sessionId": "session-1",
        "type": "reaction",
        "positive": False,
    } in responses

    assert not any(
        response.get("messageId") == "message-1"
        and response.get("type") == "reaction"
        for response in responses
    )

def test_merge_feedback_replaces_existing_reaction():
    container = FakeContainerClient(
        "https://example.com/assistant-chat-files-v2",
    )

    feedback_blob = FakeBlob(
        "user-123/session-1.feedback.json",
        {
            "sessionid": "session-1",
            "category": "feedback",
            "type": "chat-feedback",
            "deleted": "false",
        },
        json.dumps(
            {
                "sessionId": "session-1",
                "feedback_responses": [
                    {
                        "messageId": "message-1",
                        "sessionId": "session-1",
                        "type": "reaction",
                        "positive": True,
                    }
                ],
            }
        ).encode("utf-8"),
        "application/json",
    )
    container.add_blob(feedback_blob)

    routes_playground._merge_feedback_entry(
        container,
        "user-123",
        "session-1",
        {
            "messageId": "message-1",
            "sessionId": "session-1",
            "type": "reaction",
            "positive": False,
            "description": "disliked",
        },
    )

    saved = json.loads(feedback_blob.data)
    reactions = [
        response
        for response in saved["feedback_responses"]
        if response.get("messageId") == "message-1"
        and response.get("type") == "reaction"
    ]

    assert len(reactions) == 1
    assert reactions[0]["positive"] is False

def _feedback_container():
    container = FakeContainerClient("https://example.com/assistant-chat-files-v2")
    blob = FakeBlob(
        "user-123/session-1.feedback.json",
        {"sessionid": "session-1", "deleted": "false"},
        json.dumps({"sessionId": "session-1", "feedback_responses": []}).encode(),
        "application/json",
    )
    container.add_blob(blob)
    return container, blob


def _reaction_entry():
    return {"messageId": "m1", "sessionId": "session-1", "type": "reaction", "positive": True}


def test_merge_feedback_retries_once_on_conflict():
    container, blob = _feedback_container()
    container.conflict_once()

    routes_playground._merge_feedback_entry(container, "user-123", "session-1", _reaction_entry())

    assert len(container.upload_calls) == 2
    assert all(
        c["match_condition"] == routes_playground.MatchConditions.IfNotModified
        for c in container.upload_calls
    )
    # the retry must use a refreshed etag
    assert container.upload_calls[0]["etag"] != container.upload_calls[1]["etag"]
    assert len(json.loads(blob.data)["feedback_responses"]) == 1


def test_merge_feedback_raises_after_retries_exhausted():
    container, _ = _feedback_container()
    container.conflicts_remaining = 99

    with pytest.raises(routes_playground.ResourceModifiedError):
        routes_playground._merge_feedback_entry(container, "user-123", "session-1", _reaction_entry())

    assert len(container.upload_calls) == 3


def test_submit_chat_feedback_returns_409_when_retries_exhausted(monkeypatch, api_headers, test_client):
    container, _ = _feedback_container()
    container.conflicts_remaining = 99
    _set_mock_clients(monkeypatch, container)

    entry = {"messageId": "m1", "sessionId": "session-1", "type": "reaction", "positive": True} 
    body = {
        "sessionId": "session-1",
        "messageId": "m1",
        "feedback": base64.b64encode(json.dumps(entry).encode()).decode(),
    }
    response = test_client.post("/api/playground/feedback/chat", headers=api_headers, json=body)

    assert response.status_code == 409
    assert "concurrently" in response.get_json()["message"]
    assert len(container.upload_calls) == 3