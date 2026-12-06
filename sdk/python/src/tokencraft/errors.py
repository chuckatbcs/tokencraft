"""Error types for gateway replies, wire failures, and local deadlines."""

from .types import Receipt


class TokenCraftError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        status: int | None = None,
        request_id: str | None = None,
        receipt: Receipt | None = None,
        retry_after: int | None = None,
        receipt_checked_at: str | None = None,
        parameter: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
        self.receipt = receipt
        self.request_id = receipt.request_id if receipt is not None else request_id
        self.retry_after = retry_after
        self.receipt_checked_at = receipt_checked_at
        self.parameter = parameter
