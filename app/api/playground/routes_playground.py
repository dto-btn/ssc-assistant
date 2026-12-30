import base64
from email import message
import uuid
import concurrent.futures
import re
import unicodedata
import json
from datetime import datetime
from typing import Dict, Any, Optional, Tuple, List, Type, TypeVar
import logging
from urllib.parse import urlparse, quote, unquote
from werkzeug.utils import secure_filename
import mimetypes
from datetime import timezone

from utils.auth import auth, user_ad
from utils.azure_clients import get_blob_service_client
from utils.db import leave_feedback
from utils.file_manager import FileManager
from apiflask import APIBlueprint
from azure.core.exceptions import AzureError, HttpResponseError, ResourceExistsError, ResourceNotFoundError, ResourceModifiedError
from azure.core import MatchConditions
from azure.storage.blob import ContentSettings, BlobClient, ContainerClient
from utils.models import (
    PlaygroundSessionFilesQuery,
    PlaygroundFilesResponse,
    PlaygroundUploadRequest,
    PlaygroundUploadResponse,
    PlaygroundRenameSessionRequest,
    PlaygroundRenameSessionResponse,
    PlaygroundDeleteSessionsResponse,
    PlaygroundExtractTextRequest,
    PlaygroundExtractTextResponse,
    PlaygroundFeedbackRequest,
    PlaygroundChatFeedbackRequest,
    PlaygroundChatFeedbackEntry,
    PlaygroundFeedbackResponse,
    Feedback,
)

api_playground = APIBlueprint("api_playground", __name__, tag="Playground")
logger = logging.getLogger(__name__)

CONTAINER_NAME = "assistant-chat-files-v2"
MAX_SESSION_NAME_LENGTH = 200

# Align with main app's text extraction capabilities so behavior stays consistent.
SUPPORTED_MIME_TYPES = {
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/msword",
    "application/vnd.ms-word.document.macroenabled.12",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/vnd.ms-excel.sheet.macroenabled.12",
    "text/csv",
    "application/csv",
    "text/tab-separated-values",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.ms-powerpoint",
    "application/vnd.ms-powerpoint.presentation.macroenabled.12",
    "text/plain",
}

# Extension fallback helps when browsers omit MIME metadata or users rename files.
SUPPORTED_EXTENSIONS = {
    ".pdf",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
    ".csv",
    ".tsv",
    ".txt",
    ".ppt",
    ".pptx",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".bmp",
    ".webp",
    ".svg",
}

FEEDBACK_ATTACHMENT_SUPPORTED_EXTENSIONS = {
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
}

TEXT_MIME_PREFIX = "text/"
IMAGE_MIME_PREFIX = "image/"
DELETED_FLAG_VALUE = "true"
METADATA_KEY_MAX_LENGTH = 128
_METADATA_KEY_INVALID_CHARS = re.compile(r"[^a-z0-9_]")


def _is_marked_deleted(metadata: Optional[Dict[str, Any]]) -> bool:
    if not metadata:
        return False
    flag = metadata.get("deleted")
    if isinstance(flag, str):
        return flag.lower() == DELETED_FLAG_VALUE
    if isinstance(flag, bool):
        return flag
    return False


def _normalize_extension(filename: str) -> Optional[str]:
    """Extract and normalize the file extension so type checks remain consistent."""
    last_dot = filename.rfind(".")
    if last_dot == -1:
        return None
    return filename[last_dot:].lower()


# Keep attachment policy identical to the main app's extractor for `files` uploads.
def _is_supported_file(mime_type: Optional[str], filename: str, category: str) -> bool:
    """Validate whether a file is eligible for upload given its MIME or extension."""
    if category == "feedback": ## Check if the file belongs to the feedback category
        normalized_extension = _normalize_extension(filename)
        if normalized_extension and normalized_extension in FEEDBACK_ATTACHMENT_SUPPORTED_EXTENSIONS:
            return True
        return False
    if category != "files":
        return True
    normalized_mime = (mime_type or "").lower()
    if normalized_mime:
        if (
            normalized_mime in SUPPORTED_MIME_TYPES
            or normalized_mime.startswith(TEXT_MIME_PREFIX)
            or normalized_mime.startswith(IMAGE_MIME_PREFIX)
        ):
            return True

    normalized_extension = _normalize_extension(filename)
    if normalized_extension and normalized_extension in SUPPORTED_EXTENSIONS:
        return True

    return False


class PlaygroundAPIError(Exception):
    """Raised for controlled error responses."""

    def __init__(self, message: str, status_code: int):
        super().__init__(message)
        self.status_code = status_code


def _public_error_message(exc: PlaygroundAPIError) -> str:
    """Translate internal errors into user-facing language without leaking details."""
    messages = {
        400: "Bad request",
        401: "Unauthorized",
        404: "File not found",
        500: "Server error",
    }
    return messages.get(exc.status_code, "Request failed")


T = TypeVar("T")


def _coerce_to_dataclass(data: Any, cls: Type[T]) -> T:
    """Allow route decorators to pass either dicts or dataclass instances uniformly."""
    if isinstance(data, cls):
        return data
    if isinstance(data, dict):
        return cls(**data)
    raise PlaygroundAPIError("Invalid request payload", 400)


def _get_authenticated_oid() -> str:
    """Extract the caller's AAD object id to isolate blobs per user."""
    user = user_ad.current_user()  # type: ignore[attr-defined]
    if not user:
        raise PlaygroundAPIError("Invalid access token", 401)

    token_payload = getattr(user, "token", None)
    if not isinstance(token_payload, dict):
        raise PlaygroundAPIError("OID not found in token", 401)

    oid = token_payload.get("oid")
    if not oid:
        raise PlaygroundAPIError("OID not found in token", 401)

    return oid


def _get_container_client() -> ContainerClient:
    """Return the shared container client for chat attachments."""
    client = get_blob_service_client()
    return client.get_container_client(CONTAINER_NAME)


def _sanitize_blob_name(blob_name: str) -> Optional[str]:
    """Strip dangerous path characters to avoid traversal or invalid lookups."""
    if not blob_name:
        return None
    cleaned = blob_name.strip().lstrip("/").rstrip("/")
    if not cleaned or ".." in cleaned.split("/") or "\\" in cleaned:
        return None
    return cleaned


def _sanitize_metadata_key(raw_key: str) -> Optional[str]:
    """Return an Azure-safe metadata key (ASCII letters/digits/underscore)."""
    normalized = unicodedata.normalize("NFKD", raw_key).encode("ascii", "ignore").decode("ascii")
    normalized = normalized.strip().lower().replace("-", "_").replace(" ", "_")
    normalized = _METADATA_KEY_INVALID_CHARS.sub("_", normalized).strip("_")
    if not normalized:
        return None
    if not (normalized[0].isalpha() or normalized[0] == "_"):
        normalized = f"meta_{normalized}"
    return normalized[:METADATA_KEY_MAX_LENGTH]


def _encode_metadata_value(value: Any) -> str:
    """Encode metadata values to ASCII so Blob Storage accepts them reliably."""
    text = str(value)
    if all(32 <= ord(char) <= 126 for char in text):
        return text
    return quote(text, safe="")


def _decode_metadata_value(value: Optional[Any]) -> Optional[str]:
    """Decode percent-encoded metadata values for API responses."""
    if value is None:
        return None
    if not isinstance(value, str):
        return str(value)
    return unquote(value)


def _normalize_blob_metadata(raw_metadata: Optional[Dict[str, Any]]) -> Dict[str, str]:
    """Normalize metadata to Azure-safe key/value pairs."""
    if not raw_metadata:
        return {}

    normalized: Dict[str, str] = {}
    for key, value in raw_metadata.items():
        if value is None:
            continue
        safe_key = _sanitize_metadata_key(str(key))
        if not safe_key:
            continue
        normalized[safe_key] = _encode_metadata_value(value)
    return normalized


def _blob_name_from_url(file_url: str, container_client: ContainerClient) -> Optional[str]:
    """Translate a signed blob URL into a relative path within the container."""
    try:
        parsed = urlparse(file_url)
    except ValueError:
        return None

    container_parsed = urlparse(container_client.url)
    if (parsed.scheme, parsed.netloc) != (container_parsed.scheme, container_parsed.netloc):
        return None

    container_path = container_parsed.path.rstrip("/")
    request_path = parsed.path
    if not request_path.startswith(container_path + "/"):
        return None

    relative_path = request_path[len(container_path) + 1 :]
    return _sanitize_blob_name(relative_path)


def _get_blob_client_for_request(
    file_url: Optional[str],
    blob_name: Optional[str],
    oid: str,
    container_client: ContainerClient,
) -> Optional[BlobClient]:
    """Resolve the blob client for a request while enforcing the user's prefix boundary."""
    candidate = blob_name
    if candidate:
        candidate = _sanitize_blob_name(candidate)
    elif file_url:
        candidate = _blob_name_from_url(file_url, container_client)

    if not candidate or not candidate.startswith(f"{oid}/"):
        return None

    return container_client.get_blob_client(candidate)


def _resolve_optional_oid() -> Tuple[Optional[str], Optional[PlaygroundAPIError]]:
    """Attempt to authenticate but allow anonymous callers for read-only APIs."""
    try:
        return _get_authenticated_oid(), None
    except PlaygroundAPIError as exc:
        return None, exc


def _fetch_file_bytes(
    file_url: Optional[str],
    blob_name: Optional[str],
    requested_type: Optional[str],
    oid: Optional[str],
    auth_error: Optional[PlaygroundAPIError],
) -> Tuple[bytes, str]:
    """Download bytes for either authenticated users (restricted prefix) or SAS links.

    Args:
        file_url: Absolute blob URL supplied by the client when downloading anonymously.
        blob_name: Relative path inside the container when the UI already knows the blob name.
        requested_type: MIME hint provided by the caller so we can short-circuit lookups.
        oid: Authenticated caller's object id; when provided we enforce the per-user prefix.
        auth_error: Cached auth error returned by ``_resolve_optional_oid`` to bubble up later.

    Returns:
        Tuple of the file bytes and best-effort content type guess.

    Raises:
        PlaygroundAPIError: If the blob cannot be located, is marked deleted, or storage fails.
    """
    container_client = _get_container_client()

    if oid:
        # Signed-in callers are restricted to blobs under their personal prefix to prevent cross-user access.
        blob_client = _get_blob_client_for_request(file_url, blob_name, oid, container_client)
        if not blob_client:
            raise PlaygroundAPIError("File not found", 404)
        try:
            props = blob_client.get_blob_properties()
            metadata = getattr(props, "metadata", {}) or {}
            if _is_marked_deleted(metadata):
                raise PlaygroundAPIError("File not found", 404)
            file_bytes = blob_client.download_blob(max_concurrency=1).readall()
        except ResourceNotFoundError as exc:
            raise PlaygroundAPIError("File not found", 404) from exc
        except AzureError as exc:
            logger.exception("Failed to fetch blob for oid %s", oid)
            raise PlaygroundAPIError("Failed to fetch file", 500) from exc

        content_type = (
            requested_type
            or getattr(getattr(props, "content_settings", None), "content_type", None)
            or ""
        )
        return file_bytes, content_type

    if not file_url:
        if auth_error:
            raise auth_error
        raise PlaygroundAPIError("File not found", 404)

    relative_path = _blob_name_from_url(file_url, container_client)
    if not relative_path:
        raise PlaygroundAPIError("File not found", 404)

    blob_client = container_client.get_blob_client(relative_path)
    try:
        props = blob_client.get_blob_properties()
        metadata = getattr(props, "metadata", {}) or {}
        if _is_marked_deleted(metadata):
            raise PlaygroundAPIError("File not found", 404)
        file_bytes = blob_client.download_blob(max_concurrency=1).readall()
    except ResourceNotFoundError as exc:
        raise PlaygroundAPIError("File not found", 404) from exc
    except AzureError as exc:
        logger.exception("Failed to fetch blob via URL lookup", extra={"blob_name": relative_path})
        raise PlaygroundAPIError("Failed to fetch file", 500) from exc

    content_type = (
        requested_type
        or getattr(getattr(props, "content_settings", None), "content_type", None)
        or "application/octet-stream"
    )
    return file_bytes, content_type

def _merge_feedback_entry(container_client, oid: str, session_id: str, entry: Dict[str, Any]) -> None:
    """Read {sessionId}.feedback.json, replace any entry with the same messageId+kind, write it back."""
    sanitized_session = secure_filename(str(session_id)) or str(session_id)
    blob_name = f"{oid}/{sanitized_session}.feedback.json"
    blob_client = container_client.get_blob_client(blob_name)
    # Attempt to merge the feedback entry up to 3 times in case of concurrent modifications.
    for attempt in range(3):
        etag = None
        doc: Dict[str, Any]

        try:
            props = blob_client.get_blob_properties()
            etag = props.etag
            raw = blob_client.download_blob(max_concurrency=1).readall()

            try:
                parsed = json.loads(raw)
                if not isinstance(parsed, dict):
                    raise ValueError("Feedback blob root is not an object.")
                doc = parsed
            except (json.JSONDecodeError, TypeError, ValueError):
                logger.warning("Failed to parse feedback blob, initializing new document.", extra={"blob_name": blob_name})
                doc = {"sessionId": session_id, "feedback_responses": []}
        except ResourceNotFoundError:
            doc = {"sessionId": session_id, "feedback_responses": []}
        except AzureError:
            logger.exception("Failed to fetch blob properties", extra={"blob_name": blob_name})
            raise

        timestamp = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")  
        entry["submittedAt"] = timestamp

        existing = doc.get("feedback_responses", [])
        if not isinstance(existing, list):
            existing = []
        valid_existing = [e for e in existing if isinstance(e, dict)]
        existing = valid_existing
        if entry.get("type") == "reaction" and entry.get("positive") is None:
            doc["feedback_responses"] = [
                existing_entry
                for existing_entry in existing
                if not (existing_entry.get("messageId") == entry.get("messageId") and existing_entry.get("type") == "reaction")
            ]
        else:
            doc["feedback_responses"] = [
                existing_entry
                for existing_entry in existing
                if not (
                    existing_entry.get("messageId") == entry.get("messageId")
                    and existing_entry.get("type") == entry.get("type")
                )
            ] + [entry]
        doc["lastUpdated"] = timestamp

        payload = json.dumps(doc).encode("utf-8")
        metadata = _normalize_blob_metadata({
            "user_id": oid,
            "sessionid": str(session_id),
            "category": "feedback",
            "type": "chat-feedback",
            "lastupdated": timestamp,
            "deleted": "false",
        })

        try:
            upload_kwargs = {
                "overwrite": True,
                "metadata":metadata,
                "content_settings": ContentSettings(content_type="application/json"),
            }
            if etag:
                upload_kwargs["etag"] = etag
                upload_kwargs["match_condition"] = MatchConditions.IfNotModified
            
            blob_client.upload_blob(
                payload,
                **upload_kwargs,
            )
            return
        except ResourceModifiedError:
            if attempt == 2:
                raise
            logger.warning("Resource modified, retrying upload (attempt %d)", attempt + 1)
            continue

# GET /api/playground/files-for-session: Returns files for a given sessionId by searching blob metadata
@api_playground.get("/files-for-session")
@api_playground.doc(
    summary="List files for a session",
    description="Return metadata for the caller's files associated with the provided sessionId.",
    security="ApiKeyAuth",
)
@api_playground.input(PlaygroundSessionFilesQuery.Schema, location="query", arg_name="query")  # type: ignore[attr-defined]
@api_playground.output(PlaygroundFilesResponse.Schema)  # type: ignore[attr-defined]
@auth.login_required(role="chat")
@user_ad.login_required
def files_for_session(query: PlaygroundSessionFilesQuery):
    """Return metadata for every file the caller uploaded for the requested session id.

    The handler walks the authenticated user's prefix, skips any soft-deleted blobs, and
    emits the normalized metadata structure consumed by the React playground.
    """
    try:
        query = _coerce_to_dataclass(query, PlaygroundSessionFilesQuery)
    except PlaygroundAPIError as exc:
        return {"message": _public_error_message(exc)}, exc.status_code

    session_id = query.sessionId

    try:
        oid = _get_authenticated_oid()
    except PlaygroundAPIError as exc:
        logger.info("Files-for-session request blocked: %s", exc)
        return {"message": _public_error_message(exc)}, exc.status_code

    try:
        container_client = _get_container_client()
        blob_list = container_client.list_blobs(name_starts_with=f"{oid}/", include=["metadata"])
        files: List[Dict[str, Any]] = []
        session_activity: Dict[str, Dict[str, int]] = {}

        # Track per-session activity so the frontend can learn which sessions disappeared remotely.
        def _stats_for(session_id: Optional[str]) -> Optional[Dict[str, int]]:
            if not session_id:
                return None
            entry = session_activity.get(session_id)
            if entry is None:
                entry = {"active": 0, "deleted": 0}
                session_activity[session_id] = entry
            return entry

        for blob in blob_list:
            meta = getattr(blob, "metadata", {}) or {}
            session_from_meta = meta.get("sessionid")
            if _is_marked_deleted(meta):
                stats = _stats_for(session_from_meta)
                if stats is not None:
                    stats["deleted"] += 1
                continue
            stats = _stats_for(session_from_meta)
            if stats is not None:
                stats["active"] += 1
            if session_id and session_from_meta != session_id:
                continue
            content_type = None
            content_settings = getattr(blob, "content_settings", None)
            if content_settings:
                content_type = getattr(content_settings, "content_type", None)
            # Mirror the frontend's ``FileAttachment`` shape so responses hydrate Redux as-is.
            files.append(
                {
                    "name": blob.name,
                    "url": f"{container_client.url}/{blob.name}",
                    "blobName": blob.name,
                    "size": getattr(blob, "size", None),
                    "contentType": content_type,
                    "originalName": _decode_metadata_value(meta.get("originalname")),
                    "uploadedAt": meta.get("uploadedat"),
                    "sessionId": meta.get("sessionid"),
                    "category": meta.get("category"),
                    "metadataType": meta.get("type"),
                    "sessionName": _decode_metadata_value(meta.get("sessionname")),
                    "lastUpdated": meta.get("lastupdated"),
                    "lastMessageAt": meta.get("lastmessageat"),
                }
            )
        response: Dict[str, Any] = {"files": files}
        deleted_sessions = sorted(
            session
            for session, stats in session_activity.items()
            if stats.get("active", 0) == 0 and stats.get("deleted", 0) > 0
        )
        if deleted_sessions:
            response["deletedSessionIds"] = deleted_sessions
        if session_id:
            response["sessionDeleted"] = session_id in deleted_sessions and not files
        return response
    except ResourceNotFoundError:
        return {"files": []}
    except AzureError:
        logger.exception("Failed to list files for session %s", session_id)
        return {"message": "Failed to list files"}, 500


# POST /api/1.0/upload: Accepts encoded_file, name, and access token, uploads to Azure Blob Storage with user_id metadata
@api_playground.post("/upload")
@api_playground.doc(
    summary="Upload a file for the playground session",
    description="Persist a base64 encoded file in blob storage for the signed-in user.",
    security="ApiKeyAuth",
)
@api_playground.input(PlaygroundUploadRequest.Schema, arg_name="upload_request")  # type: ignore[attr-defined]
@api_playground.output(PlaygroundUploadResponse.Schema)  # type: ignore[attr-defined]
@auth.login_required(role="chat")
@user_ad.login_required
def upload_file(upload_request: PlaygroundUploadRequest):
    """Persist a base64 encoded file in blob storage for the signed-in user.

    The payload comes from the playground UI and always includes a ``data:`` URL. We sanitize
    file names, enforce the same attachment policy used by the production app, and stamp
    metadata that allows the session bootstrapper to recover archives later on.
    """
    try:
        upload_request = _coerce_to_dataclass(upload_request, PlaygroundUploadRequest)
    except PlaygroundAPIError as exc:
        return {"message": _public_error_message(exc)}, exc.status_code
    encoded_file = upload_request.encoded_file
    original_name = upload_request.name
    session_id = upload_request.sessionId or upload_request.session_id
    category = (upload_request.category or "files").lower()
    ALLOWED_CATEGORIES = {"files", "chat", "feedback"}
    safe_category = "chat" if category not in ALLOWED_CATEGORIES else category
    mime_type = upload_request.fileType or upload_request.mimeType or upload_request.type
    metadata_input = upload_request.metadata
    extra_metadata: Dict[str, Any] = metadata_input if isinstance(metadata_input, dict) else {}

    if not encoded_file or not original_name:
        return {"message": "encoded_file and name are required"}, 400

    try:
        oid = _get_authenticated_oid()
    except PlaygroundAPIError as exc:
        logger.info("Upload request blocked: %s", exc)
        return {"message": _public_error_message(exc)}, exc.status_code

    normalized_name = secure_filename(original_name)
    if not normalized_name:
        return {"message": "Invalid file name"}, 400

    encoded_payload = encoded_file
    if encoded_payload.startswith("data:"):
        encoded_payload = encoded_payload.split(",", 1)[-1]
    try:
        file_bytes = base64.b64decode(encoded_payload)
    except Exception:
        return {"message": "Failed to decode file"}, 400

    resolved_mime = mime_type or mimetypes.guess_type(normalized_name)[0]
    if not _is_supported_file(resolved_mime, normalized_name, safe_category):
        return {"message": "Unsupported file type"}, 400
    mime_type = resolved_mime or mime_type

    session_segment = f"{session_id}/" if session_id else ""

    if safe_category == "chat":
        if not session_id:
            return {"message": "sessionId is required for chat archives"}, 400

        sanitized_session = secure_filename(str(session_id)) or str(session_id)
        base_filename = f"{sanitized_session}.chat.json"
        blob_name = f"{oid}/{base_filename}"
    elif safe_category == "feedback":
        message_id = extra_metadata.get("messageId")
        if not message_id:
            return {"message": "messageId is required for feedback attachments"}, 400
        blob_name = f"{oid}/{safe_category}/{session_segment}{message_id}_{normalized_name}"
    else:
        blob_name = f"{oid}/{safe_category}/{session_segment}{uuid.uuid4().hex}_{normalized_name}"

    uploaded_at = datetime.utcnow().isoformat() + "Z"
    metadata = {
        "user_id": oid,
        "originalname": original_name,
        "uploadedat": uploaded_at,
        "category": safe_category,
    }
    if session_id:
        metadata["sessionid"] = str(session_id)
    if mime_type:
        metadata["mimetype"] = mime_type
    metadata["deleted"] = "false"
    for key, value in extra_metadata.items():
        if value is None:
            continue
        metadata[str(key).lower()] = value

    metadata["lastupdated"] = uploaded_at
    metadata = _normalize_blob_metadata(metadata)

    try:
        container_client = _get_container_client()
    except AzureError:
        logger.exception("Failed to access blob service for oid %s", oid)
        return {"message": "Upload failed"}, 500

    try:
        container_client.create_container()
    except ResourceExistsError:
        pass
    except AzureError:
        logger.exception("Failed to ensure container exists for oid %s", oid)
        return {"message": "Upload failed"}, 500

    try:
        blob_client = container_client.get_blob_client(blob_name)
        content_settings = ContentSettings(content_type=mime_type) if mime_type else None
        blob_client.upload_blob(
            file_bytes,
            overwrite=True,
            metadata=metadata,
            content_settings=content_settings,
        )
        blob_url = blob_client.url
    except HttpResponseError as exc:
        if getattr(exc, "error_code", None) == "InvalidMetadata":
            logger.warning(
                "Upload rejected due to invalid metadata",
                extra={"oid": oid, "blob_name": blob_name, "metadata_keys": sorted(metadata.keys())},
            )
            return {"message": "Upload failed: invalid metadata"}, 400
        logger.exception("Failed to upload blob for oid %s", oid)
        return {"message": "Upload failed"}, 500
    except AzureError:
        logger.exception("Failed to upload blob for oid %s", oid)
        return {"message": "Upload failed"}, 500

    file_payload = {
        "name": blob_name,
        "url": blob_url,
        "blobName": blob_name,
        "size": len(file_bytes),
        "contentType": mime_type,
        "originalName": original_name,
        "uploadedAt": uploaded_at,
        "lastUpdated": metadata.get("lastupdated"),
        "sessionId": str(session_id) if session_id else None,
        "category": safe_category,
        "metadataType": metadata.get("type"),
        "sessionName": metadata.get("sessionname"),
        "lastMessageAt": metadata.get("lastmessageat"),
    }
    return {"file": file_payload, "message": "Uploaded"}


@api_playground.post("/sessions/<string:session_id>/rename")
@api_playground.doc(
    summary="Rename a playground session",
    description="Updates blob metadata so other clients see the new session name.",
    security="ApiKeyAuth",
)
@api_playground.input(PlaygroundRenameSessionRequest.Schema, arg_name="payload")  # type: ignore[attr-defined]
@api_playground.output(PlaygroundRenameSessionResponse.Schema)  # type: ignore[attr-defined]
@auth.login_required(role="chat")
@user_ad.login_required
def rename_session(session_id: str, payload: PlaygroundRenameSessionRequest):
    """Persist a new session name to blob metadata for every matching file."""
    if not session_id:
        return {"message": "session_id is required"}, 400

    try:
        payload = _coerce_to_dataclass(payload, PlaygroundRenameSessionRequest)
    except PlaygroundAPIError as exc:
        return {"message": _public_error_message(exc)}, exc.status_code

    new_name = (payload.name or "").strip()
    if not new_name:
        return {"message": "name is required"}, 400
    if len(new_name) > MAX_SESSION_NAME_LENGTH:
        new_name = new_name[:MAX_SESSION_NAME_LENGTH]

    try:
        oid = _get_authenticated_oid()
    except PlaygroundAPIError as exc:
        logger.info("Rename-session request blocked: %s", exc)
        return {"message": _public_error_message(exc)}, exc.status_code

    try:
        container_client = _get_container_client()
    except AzureError:
        logger.exception("Failed to access blob service for oid %s", oid)
        return {"message": "Rename failed"}, 500

    timestamp = datetime.utcnow().isoformat() + "Z"
    updated_count = 0
    matched_session = False
    failed: List[str] = []

    try:
        blobs_iterator = container_client.list_blobs(name_starts_with=f"{oid}/", include=["metadata"])
    except ResourceNotFoundError:
        return {"message": f"Session {session_id} not found"}, 404
    except AzureError:
        logger.exception("Failed to enumerate blobs for rename", extra={"oid": oid})
        return {"message": "Rename failed"}, 500

    for blob in blobs_iterator:
        metadata = getattr(blob, "metadata", {}) or {}
        if metadata.get("sessionid") != str(session_id):
            continue
        matched_session = True
        if _is_marked_deleted(metadata):
            continue

        # Store a normalized name + timestamp so other browser tabs notice the rename on refresh.
        normalized_metadata = _normalize_blob_metadata(metadata)
        normalized_metadata["sessionname"] = _encode_metadata_value(new_name)
        normalized_metadata["lastupdated"] = timestamp

        blob_client = container_client.get_blob_client(blob.name)
        try:
            blob_client.set_blob_metadata(normalized_metadata)
            updated_count += 1
        except AzureError:
            failed.append(blob.name)
            logger.exception("Failed to persist session rename", extra={"oid": oid, "blob_name": blob.name})

    if not matched_session:
        return {"message": f"Session {session_id} not found"}, 404

    if failed:
        return {
            "updatedCount": updated_count,
            "failed": failed,
        }, 207

    return {"updatedCount": updated_count}


@api_playground.delete("/sessions/<string:session_id>")
@api_playground.doc(
    summary="Soft delete a playground session",
    description="Marks all blobs associated with the session as deleted without removing the files.",
    security="ApiKeyAuth",
)
@auth.login_required(role="chat")
@user_ad.login_required
def delete_session(session_id: str):
    """Mark all files for the caller's session as deleted in blob metadata."""
    if not session_id:
        return {"message": "session_id is required"}, 400

    try:
        oid = _get_authenticated_oid()
    except PlaygroundAPIError as exc:
        logger.info("Delete-session request blocked: %s", exc)
        return {"message": _public_error_message(exc)}, exc.status_code

    try:
        container_client = _get_container_client()
    except AzureError:
        logger.exception("Failed to access blob service for oid %s", oid)
        return {"message": "Delete failed"}, 500

    timestamp = datetime.utcnow().isoformat() + "Z"
    deleted_count = 0
    failed: List[str] = []

    try:
        blobs_iterator = container_client.list_blobs(name_starts_with=f"{oid}/", include=["metadata"])
    except ResourceNotFoundError:
        return {"deletedCount": 0}
    except AzureError:
        logger.exception("Failed to enumerate blobs for delete", extra={"oid": oid})
        return {"message": "Delete failed"}, 500

    for blob in blobs_iterator:
        metadata = getattr(blob, "metadata", {}) or {}
        if metadata.get("sessionid") != str(session_id):
            continue
        if _is_marked_deleted(metadata):
            continue
        metadata = _normalize_blob_metadata(metadata)
        metadata["deleted"] = DELETED_FLAG_VALUE
        metadata["deletedat"] = timestamp
        metadata["lastupdated"] = timestamp

        blob_client = container_client.get_blob_client(blob.name)
        try:
            blob_client.set_blob_metadata(metadata)
            deleted_count += 1
        except AzureError:
            failed.append(blob.name)
            logger.exception(
                "Failed to mark blob deleted",
                extra={"oid": oid, "blob_name": blob.name},
            )

    if failed:
        return {
            "message": "Delete completed with errors",
            "deletedCount": deleted_count,
            "failed": failed,
        }, 207

    return {"deletedCount": deleted_count}


@api_playground.delete("/sessions")
@api_playground.doc(
    summary="Soft delete all playground sessions",
    description="Marks all blobs associated with the caller as deleted.",
    security="ApiKeyAuth",
)
@api_playground.output(PlaygroundDeleteSessionsResponse.Schema)  # type: ignore[attr-defined]
@auth.login_required(role="chat")
@user_ad.login_required
def delete_all_sessions():
    """Mark all files for the caller as deleted in blob metadata."""
    try:
        oid = _get_authenticated_oid()
    except PlaygroundAPIError as exc:
        logger.info("Delete-all-sessions request blocked: %s", exc)
        return {"message": _public_error_message(exc)}, exc.status_code

    try:
        container_client = _get_container_client()
    except AzureError:
        logger.exception("Failed to access blob service for oid %s", oid)
        return {"message": "Delete failed"}, 500

    from datetime import timezone
    timestamp = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    deleted_count = 0
    failed: List[str] = []

    try:
        blobs_iterator = container_client.list_blobs(name_starts_with=f"{oid}/", include=["metadata"])
    except ResourceNotFoundError:
        return {"deletedCount": 0, "failed": [], "message": "No sessions found to delete"}
    except AzureError:
        logger.exception("Failed to enumerate blobs for delete all", extra={"oid": oid})
        return {"message": "Delete failed", "deletedCount": 0, "failed": []}, 500

    def _mark_deleted(blob):
        metadata = getattr(blob, "metadata", {}) or {}
        if _is_marked_deleted(metadata):
            return None  # Already deleted
            
        metadata = _normalize_blob_metadata(metadata)
        metadata["deleted"] = DELETED_FLAG_VALUE
        metadata["deletedat"] = timestamp
        metadata["lastupdated"] = timestamp

        blob_client = container_client.get_blob_client(blob.name)
        try:
            blob_client.set_blob_metadata(metadata)
            return True, None
        except AzureError:
            logger.exception(
                "Failed to mark blob deleted during bulk operation",
                extra={"oid": oid, "blob_name": blob.name},
            )
            return False, blob.name

    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as executor:
        # Process blobs as they are yielded by the iterator to avoid materializing the full list
        results = executor.map(_mark_deleted, blobs_iterator)

        for res in results:
            if res is None:
                continue
            success, blob_name = res
            if success:
                deleted_count += 1
            else:
                failed.append(blob_name)

    if failed:
        return {
            "message": "Bulk delete completed with errors",
            "deletedCount": deleted_count,
            "failed": failed,
        }, 207

    return {"deletedCount": deleted_count, "failed": [], "message": "Success"}


# POST /api/playground/extract-file-text: Accepts fileUrl and fileType, returns extracted text
@api_playground.post("/extract-file-text")
@api_playground.doc(
    summary="Extract text from a file",
    description="Fetch a remote file and extract plain text using the FileManager helper.",
)
@api_playground.input(PlaygroundExtractTextRequest.Schema, arg_name="payload")  # type: ignore[attr-defined]
@api_playground.output(PlaygroundExtractTextResponse.Schema)  # type: ignore[attr-defined]
def extract_file_text(payload: PlaygroundExtractTextRequest):
    """Fetch a remote file and extract plain text using the FileManager helper.

    The same endpoint also powers inline previews by returning a base64 ``dataUrl`` when
    ``responseFormat`` is set to ``data_url``.
    """
    try:
        payload = _coerce_to_dataclass(payload, PlaygroundExtractTextRequest)
    except PlaygroundAPIError as exc:
        return {"error": _public_error_message(exc)}, exc.status_code
    file_url = payload.fileUrl
    blob_name = payload.blobName
    requested_type = payload.fileType
    response_format = (payload.responseFormat or "text").strip().lower()
    if not file_url and not blob_name:
        return {"error": "fileUrl or blobName is required"}, 400

    oid, auth_error = _resolve_optional_oid()
    try:
        file_bytes, resolved_type = _fetch_file_bytes(
            file_url,
            blob_name,
            requested_type,
            oid,
            auth_error,
        )
    except PlaygroundAPIError as exc:
        logger.info("Extract-file-text request failed: %s", exc)
        return {"error": _public_error_message(exc)}, exc.status_code

    if response_format == "data_url":
        content_type = resolved_type or requested_type or "application/octet-stream"
        encoded = base64.b64encode(file_bytes).decode("utf-8")
        data_url = f"data:{content_type};base64,{encoded}"
        return {"dataUrl": data_url, "contentType": content_type}

    try:
        fm = FileManager(file_bytes, resolved_type)
        text = fm.extract_text()
    except Exception:
        logger.exception(
            "Failed to extract text for resource", extra={"blob_name": blob_name, "file_url": file_url}
        )
        return {"error": "Failed to extract text"}, 500

    return {"extractedText": text}


@api_playground.post("/feedback")
@api_playground.doc(
    summary="Submit playground feedback",
    description="Stores thumbs-up/down or written feedback for the playground experience.",
    security="ApiKeyAuth",
)
@api_playground.input(PlaygroundFeedbackRequest.Schema, arg_name="payload")  # type: ignore[attr-defined]
@api_playground.output(PlaygroundFeedbackResponse.Schema)  # type: ignore[attr-defined]
@auth.login_required(role="chat")
@user_ad.login_required
def submit_feedback(payload: PlaygroundFeedbackRequest):
    """Persist playground feedback without depending on the legacy chat routes."""
    try:
        payload = _coerce_to_dataclass(payload, PlaygroundFeedbackRequest)
    except PlaygroundAPIError as exc:
        return {"message": _public_error_message(exc)}, exc.status_code

    feedback = Feedback(
        feedback=payload.feedback,
        positive=payload.positive,
        uuid=payload.uuid or str(uuid.uuid4()),
        source=payload.source or "playground",
    )

    try:
        leave_feedback(feedback)
    except Exception:
        logger.exception("Failed to store playground feedback")
        return {"message": "Failed to save feedback"}, 500

    return {"message": "Feedback saved!"}

@api_playground.post("/feedback/chat")
@api_playground.input(PlaygroundChatFeedbackRequest.Schema, arg_name="payload")  # type: ignore[attr-defined]
@api_playground.output(PlaygroundFeedbackResponse.Schema)  # type: ignore[attr-defined]
@auth.login_required(role="chat")
@user_ad.login_required
def submit_chat_feedback(payload: PlaygroundChatFeedbackRequest):
    try:
        payload = _coerce_to_dataclass(payload, PlaygroundChatFeedbackRequest)
        oid = _get_authenticated_oid()
    except PlaygroundAPIError as exc:
        return {"message": _public_error_message(exc)}, exc.status_code

    encoded_payload = payload.feedback
    if encoded_payload.startswith("data:"):
        encoded_payload = encoded_payload.split(",", 1)[-1]

    try:
        file_bytes = base64.b64decode(encoded_payload)
    except Exception:
        return {"message": "Failed to decode feedback file"}, 400
    try:
        entry = json.loads(file_bytes)
        _=_coerce_to_dataclass(entry, PlaygroundChatFeedbackEntry)
    except (json.JSONDecodeError, ValueError, TypeError, PlaygroundAPIError):
        logger.exception("Failed to decode playground chat feedback")
        return {"message": "Invalid feedback payload"}, 400
    
    entry["messageId"] = payload.messageId
    entry["sessionId"] = payload.sessionId
    try:
        container_client = _get_container_client()
        container_client.create_container()
    except ResourceExistsError:
        pass
    except AzureError:
        logger.exception("Failed to access blob service for oid %s", oid)
        return {"message": "Server error"}, 500
    try:
        _merge_feedback_entry(container_client, oid, payload.sessionId, entry)
    except ResourceModifiedError:
        logger.warning(
            "Feedback blob changed during concurrent update",
            extra={
                "oid": oid,
                "session_id": payload.sessionId,
                "message_id": payload.messageId,
            },
        )
        return {
            "message": "Feedback changed concurrently. Please try again."
        }, 409
    except Exception:
        logger.exception("Failed to store playground chat feedback")
        return {"message": "Failed to save feedback"}, 500

    return {"message": "Feedback saved!"}