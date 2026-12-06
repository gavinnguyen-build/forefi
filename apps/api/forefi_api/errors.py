"""ApiErrorBody (packages/shared-types/src/api.ts) as an exception + HTTP mapping."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

log = logging.getLogger("forefi.api")

STATUS_BY_CODE: dict[str, int] = {
    "insufficient_balance": 402,
    "price_moved": 409,
    "quote_expired": 409,
    "market_closed": 409,
    "region_blocked": 451,
    "limit_exceeded": 403,
    "not_found": 404,
    "unauthorized": 401,
    "invalid": 422,
    "unavailable": 503,
}
# Optional ApiErrorBody fields; all are decimal strings (or an id).
EXTRA_KEYS = ("need", "balance", "bet", "newPrice", "newShares", "oldShares", "newQuoteId")


class ApiError(Exception):
    def __init__(self, code: str, message: str, *, status: int | None = None, **extra: Any) -> None:
        super().__init__(message)
        self.code = code if code in STATUS_BY_CODE else "unavailable"
        self.message = message
        self.status = status or STATUS_BY_CODE[self.code]
        self.extra = {k: str(v) for k, v in extra.items() if k in EXTRA_KEYS and v is not None}

    def body(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message, **self.extra}

    @classmethod
    def from_body(cls, body: Any, *, http_status: int | None = None) -> ApiError:
        """Build from an executor error payload; anything unrecognised becomes `unavailable`."""
        if isinstance(body, dict) and isinstance(body.get("code"), str) and body["code"] in STATUS_BY_CODE:
            extra = {k: body[k] for k in EXTRA_KEYS if body.get(k) is not None}
            return cls(body["code"], str(body.get("message") or "Something went wrong."), **extra)
        if http_status is not None and 400 <= http_status < 500 and http_status != 401:
            return cls("invalid", "That didn't work. Check the details and try again.")
        return cls("unavailable", "We're having trouble right now. Try again in a moment.")


def not_found(what: str = "That") -> ApiError:
    return ApiError("not_found", f"{what} wasn't found.")


def invalid(message: str) -> ApiError:
    return ApiError("invalid", message)


def forbidden(message: str = "You can't do that.") -> ApiError:
    return ApiError("unauthorized", message, status=403)


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError) -> JSONResponse:
        return JSONResponse(exc.body(), status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        loc = ".".join(str(p) for p in first.get("loc", ()) if p not in ("body", "query", "path"))
        msg = f"Check “{loc}” and try again." if loc else "Check the details and try again."
        return JSONResponse({"code": "invalid", "message": msg}, status_code=422)

    @app.exception_handler(StarletteHTTPException)
    async def _http(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        code = {401: "unauthorized", 403: "unauthorized", 404: "not_found", 405: "invalid"}.get(exc.status_code)
        if code is None:
            code = "invalid" if 400 <= exc.status_code < 500 else "unavailable"
        message = exc.detail if isinstance(exc.detail, str) else "Something went wrong."
        return JSONResponse({"code": code, "message": message}, status_code=exc.status_code)

    @app.exception_handler(Exception)
    async def _unhandled(_: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled error", exc_info=exc)
        return JSONResponse(
            {"code": "unavailable", "message": "We're having trouble right now. Try again in a moment."},
            status_code=500,
        )
