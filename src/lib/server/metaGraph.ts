import { NextResponse } from 'next/server';
import { GRAPH_API_BASE } from '@/lib/meta/constants';
import { noteMetaUsage } from './metaUsage';

export interface MetaGraphErrorEnvelope {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
    error_user_title?: string;
    error_user_msg?: string;
}

export interface MetaGraphResult<T = Record<string, unknown>> {
    ok: boolean;
    status: number;
    data: T & { error?: MetaGraphErrorEnvelope };
}

/**
 * Make a Graph API request with Bearer auth, a hard timeout, and safe JSON
 * parsing. `path` is relative to `GRAPH_API_BASE` (e.g. `act_123/campaigns`).
 */
export async function metaGraphRequest<T = Record<string, unknown>>(
    path: string,
    accessToken: string,
    options?: {
        method?: 'GET' | 'POST';
        form?: Record<string, string>;
        timeoutMs?: number;
    }
): Promise<MetaGraphResult<T>> {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const method = options?.method ?? (options?.form ? 'POST' : 'GET');
    const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
    };
    let body: string | undefined;
    if (options?.form) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(options.form).toString();
    }
    const response = await fetch(`${GRAPH_API_BASE}${cleanPath}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(options?.timeoutMs ?? 30_000),
    });
    const data = (await response.json().catch(() => ({}))) as T & { error?: MetaGraphErrorEnvelope };
    noteMetaUsage(response, `${method} ${cleanPath.split('?')[0]}`, !response.ok || !!data.error);
    return {
        ok: response.ok && !data.error,
        status: response.status,
        data,
    };
}

/** True when a Graph error envelope indicates an expired or invalid OAuth token. */
export function isMetaTokenErrorCode(code: unknown): boolean {
    return code === 190 || code === 102;
}

/**
 * Turn a Meta Graph error response into a consistent NextResponse envelope.
 * Expired/invalid tokens (190 / 102) always become 401 `TOKEN_EXPIRED`.
 */
export function metaErrorResponse(
    data: { error?: MetaGraphErrorEnvelope },
    status: number,
    fallback: string,
    opts?: { defaultStatus?: number; includeFullResponse?: boolean }
): NextResponse {
    if (isMetaTokenErrorCode(data.error?.code)) {
        return NextResponse.json(
            {
                error: 'Meta access token expired',
                code: 'TOKEN_EXPIRED',
                errorCode: data.error?.code,
                details: data.error,
            },
            { status: 401 }
        );
    }

    const httpStatus = opts?.defaultStatus ?? (status >= 400 ? status : 502);
    return NextResponse.json(
        {
            error: data.error?.message || fallback,
            errorType: data.error?.type,
            errorCode: data.error?.code,
            errorSubcode: data.error?.error_subcode,
            fbtraceId: data.error?.fbtrace_id,
            details: data.error,
            ...(opts?.includeFullResponse !== false ? { fullResponse: data } : {}),
        },
        { status: httpStatus }
    );
}
