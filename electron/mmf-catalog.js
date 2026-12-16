const { createHash } = require("node:crypto");
const { CUSTOMER_PROFILE_URL, OBJECT_PREVIEWS_URL, requestMmfJson } = require("./mmf-request-policy");

const MMF_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:142.0) Gecko/20100101 Firefox/142.0";
const CATALOG_LOAD_MODES = ["listing", "library", "creator"];
const PREVIEW_PROCESS_CHUNK_SIZE = 400;

function normalizeCatalogLoadMode(value) {
    const normalized = typeof value === "string" ? value.trim() : "";
    const legacyMap = {
        owned: "listing",
        library_all: "library"
    };

    if (legacyMap[normalized]) {
        return legacyMap[normalized];
    }

    return CATALOG_LOAD_MODES.includes(normalized) ? normalized : "library";
}

function normalizeCreatorIdFilter(value) {
    if (value === undefined || value === null) {
        return "";
    }

    return String(value).trim();
}

function extractMmfCustomerProfile(meJson) {
    const customer = meJson && typeof meJson.customer === "object" ? meJson.customer : {};
    const metadata = customer.metadata && typeof customer.metadata === "object" ? customer.metadata : {};

    const usernameCandidates = [
        metadata.mmf_username,
        metadata.username,
        customer.username,
        metadata.slug
    ];

    let username = "";
    usernameCandidates.forEach((candidate) => {
        if (!username && typeof candidate === "string" && candidate.trim()) {
            username = candidate.trim();
        }
    });

    return {
        mmfId: String(metadata.mmf_id || "").trim(),
        username
    };
}

function extractObjectIdFromUrl(urlValue) {
    if (typeof urlValue !== "string" || !urlValue) {
        return "";
    }

    const objectMatch = urlValue.match(/\/object\/(\d+)(?:\/|$)/i);
    if (objectMatch) {
        return objectMatch[1];
    }

    return "";
}

function extractCatalogItemFromPreview(preview) {
    if (!preview || typeof preview !== "object") {
        return null;
    }

    const id = String(
        preview.originalId !== undefined && preview.originalId !== null
            ? preview.originalId
            : preview.id !== undefined && preview.id !== null
                ? String(preview.id).replace(/^object-/i, "")
                : ""
    ).trim();

    if (!/^\d+$/.test(id)) {
        return null;
    }

    const name = String(preview.name || preview.title || preview.objectName || "").trim();
    const creatorId = preview.creatorId !== undefined && preview.creatorId !== null
        ? String(preview.creatorId).trim()
        : "";
    const creatorName = String(preview.creatorName || "").trim();
    const creatorUsername = String(preview.creatorUsername || "").trim();

    return {
        id,
        name,
        creatorId,
        creatorName,
        creatorUsername
    };
}

function extractCatalogItemFromStoreProduct(product) {
    if (!product || typeof product !== "object") {
        return null;
    }

    const urlCandidates = [product.absolute_url, product.url, product.obj_url];
    let id = "";

    urlCandidates.forEach((urlValue) => {
        if (!id) {
            id = extractObjectIdFromUrl(urlValue);
        }
    });

    if (!id) {
        const rawId = product.object_id !== undefined
            ? product.object_id
            : product.originalId !== undefined
                ? product.originalId
                : product.objectId;

        if (rawId !== undefined && rawId !== null) {
            const asString = String(rawId).trim();
            if (/^\d+$/.test(asString)) {
                id = asString;
            }
        }
    }

    if (!id) {
        return null;
    }

    const name = String(product.name || product.title || "").trim();
    const creatorId = String(
        product.creator_id
        ?? product.creatorId
        ?? (product.creator && product.creator.id)
        ?? ""
    ).trim();
    const creatorName = String(
        product.creator_name
        ?? product.creatorName
        ?? (product.creator && (product.creator.name || product.creator.display_name))
        ?? ""
    ).trim();
    const creatorUsername = String(
        product.creator_username
        ?? product.creatorUsername
        ?? (product.creator && product.creator.username)
        ?? ""
    ).trim();

    return {
        id,
        name,
        creatorId,
        creatorName,
        creatorUsername
    };
}

function mergeCatalogItems(targetMap, items, source) {
    items.forEach((item) => {
        if (!item || !/^\d+$/.test(item.id)) {
            return;
        }

        const existing = targetMap.get(item.id);
        if (!existing) {
            targetMap.set(item.id, {
                id: item.id,
                name: item.name || "",
                creatorId: item.creatorId || "",
                creatorName: item.creatorName || "",
                creatorUsername: item.creatorUsername || "",
                sources: [source]
            });
            return;
        }

        if (!existing.name && item.name) {
            existing.name = item.name;
        }

        if (!existing.creatorId && item.creatorId) {
            existing.creatorId = item.creatorId;
        }

        if (!existing.creatorName && item.creatorName) {
            existing.creatorName = item.creatorName;
        }

        if (!existing.creatorUsername && item.creatorUsername) {
            existing.creatorUsername = item.creatorUsername;
        }

        if (!existing.sources.includes(source)) {
            existing.sources.push(source);
        }
    });
}

function previewCount(value) {
    if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return null;
    const count = Number(value);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function parseObjectPreviewsPayload(json) {
    if (Array.isArray(json)) return { items: json, format: "unpaged" };
    if (!json || typeof json !== "object") return null;

    const arrays = ["data", "items", "previews", "objects", "results"]
        .map((key) => json[key])
        .filter(Array.isArray);
    const items = arrays.find((rows) => rows.length) || arrays[0];
    if (!items) return null;

    const totals = [json.total, json.totalCount].filter((value) => value !== undefined).map(previewCount);
    const total = totals[0];
    if (totals.some((count) => count === null || count !== total)) return null;

    if (json.page === undefined && json.perPage === undefined) {
        return total === undefined || total === items.length ? { items, format: "unpaged" } : null;
    }

    const page = previewCount(json.page);
    const perPage = previewCount(json.perPage);
    if (!page || !perPage || total === undefined) return null;
    const remaining = total - (page - 1) * perPage;
    if (remaining < 0 || items.length !== Math.min(perPage, remaining)) return null;
    return { items, format: "paged", page, perPage, total };
}

function checkPreviewResponse(response, page) {
    const label = `Data-library page ${page}`;
    if (response.statusCode !== 200) return { message: `${label} returned HTTP ${response.statusCode}.` };
    if (response.truncated) return { message: `${label} exceeded the response size limit.` };
    const value = parseObjectPreviewsPayload(response.json);
    if (!value) return { message: `${label} has missing or inconsistent pagination data.` };
    if (value.items.some((row) => !extractCatalogItemFromPreview(row))) {
        return { message: `${label} contains entries without a usable model ID.` };
    }
    return { value };
}

function previewPageFingerprint(items) {
    // Use preview and original IDs to detect a response that repeats a page
    // while still allowing the same model to have multiple preview entries.
    return createHash("sha256")
        .update(JSON.stringify(items.map((item) => [item.id ?? null, item.originalId ?? null])))
        .digest("hex");
}

function previewMatchesLoadMode(preview, mmfId, loadMode, creatorIdFilter) {
    if (loadMode === "library") {
        return true;
    }

    const creatorId = preview && preview.creatorId !== undefined && preview.creatorId !== null
        ? String(preview.creatorId).trim()
        : "";

    if (!creatorId) {
        return false;
    }

    if (loadMode === "creator") {
        return Boolean(creatorIdFilter) && creatorId === creatorIdFilter;
    }

    return Boolean(mmfId) && creatorId === mmfId;
}

function yieldToEventLoop() {
    return new Promise((resolve) => {
        setImmediate(resolve);
    });
}

async function mergePreviewsInChunks(collected, previews, mmfId, loadMode, creatorIdFilter, onProgress) {
    const total = previews.length;
    if (total === 0) {
        return 0;
    }

    let matched = 0;

    for (let offset = 0; offset < total; offset += PREVIEW_PROCESS_CHUNK_SIZE) {
        if (offset > 0) {
            await yieldToEventLoop();
        }

        const end = Math.min(offset + PREVIEW_PROCESS_CHUNK_SIZE, total);
        const chunkItems = [];

        for (let index = offset; index < end; index += 1) {
            const preview = previews[index];
            if (!previewMatchesLoadMode(preview, mmfId, loadMode, creatorIdFilter)) {
                continue;
            }

            const item = extractCatalogItemFromPreview(preview);
            if (item) {
                chunkItems.push(item);
            }
        }

        matched += chunkItems.length;
        mergeCatalogItems(collected, chunkItems, "objectPreviews");

        emitCatalogProgress(onProgress, {
            phase: "library",
            processed: end,
            total,
            collected: collected.size,
            message: `Processing library: ${end.toLocaleString()} / ${total.toLocaleString()} entries (${collected.size.toLocaleString()} unique IDs)…`
        });
    }

    return matched;
}

async function fetchJson(requestJson, url, cookie, extraHeaders = {}, requestOptions = {}) {
    return requestJson(url, {
        headers: {
            "User-Agent": MMF_USER_AGENT,
            Accept: "application/json",
            Cookie: cookie,
            ...extraHeaders
        },
        ...requestOptions
    });
}

async function fetchObjectPreviewsPage(requestJson, cookie, query = "", requestOptions = {}) {
    const suffix = query ? (query.startsWith("?") ? query : `?${query}`) : "";
    return requestMmfJson(requestJson, "object-previews", `${OBJECT_PREVIEWS_URL}${suffix}`, {
        ...requestOptions,
        headers: {
            "User-Agent": MMF_USER_AGENT,
            Accept: "application/json",
            Cookie: cookie
        }
    });
}

async function fetchAllObjectPreviews(
    requestJson,
    cookie,
    mmfId,
    loadMode,
    creatorIdFilter,
    sleep,
    pageDelayMs,
    rateLimits,
    onProgress
) {
    const collected = new Map();
    const warnings = [];
    const largeRequestOptions = {
        maxResponseBytes: rateLimits.catalogObjectPreviewsMaxBytes || 64 * 1024 * 1024,
        timeoutMs: rateLimits.catalogObjectPreviewsTimeoutMs || 180000
    };

    emitCatalogProgress(onProgress, {
        phase: "library",
        message: "Downloading objectPreviews (data library)…"
    });

    const failure = (message) => ({ ok: false, reason: "catalog-incomplete", message });
    const first = checkPreviewResponse(await fetchObjectPreviewsPage(requestJson, cookie, "", largeRequestOptions), 1);
    if (!first.value) return failure(first.message);

    const { items, format, page, perPage, total } = first.value;
    if (format === "paged" && page !== 1) return failure("The data-library feed did not start at page 1.");
    const allPreviewRows = [...items];
    const pageCount = format === "paged" ? Math.max(1, Math.ceil(total / perPage)) : 1;

    if (format === "unpaged" && items.length) {
        warnings.push(`The data-library feed returned ${items.length.toLocaleString()} entries without pagination metadata.`);
    }

    const seenPages = new Set([previewPageFingerprint(items)]);
    for (let nextPage = 2; nextPage <= pageCount; nextPage++) {
        await sleep(pageDelayMs);
        emitCatalogProgress(onProgress, {
            phase: "library",
            page: nextPage,
            totalPages: pageCount,
            collected: allPreviewRows.length,
            message: `Data-library page ${nextPage} of ${pageCount}…`
        });

        const response = await fetchObjectPreviewsPage(
            requestJson, cookie, `page=${nextPage}&perPage=${perPage}`, largeRequestOptions
        );
        const checked = checkPreviewResponse(response, nextPage);
        if (!checked.value) return failure(checked.message);
        const parsed = checked.value;
        if (parsed.format !== "paged" || parsed.page !== nextPage || parsed.perPage !== perPage || parsed.total !== total) {
            return failure(`Data-library page ${nextPage} changed the pagination contract.`);
        }
        const fingerprint = previewPageFingerprint(parsed.items);
        if (seenPages.has(fingerprint)) return failure(`Data-library page ${nextPage} repeated a previous page.`);
        seenPages.add(fingerprint);
        for (const row of parsed.items) allPreviewRows.push(row);
    }

    if (loadMode !== "library" && allPreviewRows.some((row) => !String(row.creatorId ?? "").trim())) {
        return failure("Some data-library entries have no creator ID for the requested filter.");
    }

    emitCatalogProgress(onProgress, {
        phase: "library",
        processed: 0,
        total: allPreviewRows.length,
        collected: 0,
        message: `Parsing ${allPreviewRows.length.toLocaleString()} library entries…`
    });

    const matchedRows = await mergePreviewsInChunks(
        collected,
        allPreviewRows,
        mmfId,
        loadMode,
        creatorIdFilter,
        onProgress
    );

    if (loadMode === "listing" && matchedRows === 0 && allPreviewRows.length > 0) {
        warnings.push(
            `No library entries matched your creator ID (${mmfId}). Use “Library” to include purchases, gifts, and tribe models.`
        );
    }

    if (loadMode === "creator" && matchedRows === 0 && allPreviewRows.length > 0) {
        warnings.push(
            `No library entries matched creator ID ${creatorIdFilter}.`
        );
    }

    return {
        ok: true,
        items: [...collected.values()],
        rawEntryCount: allPreviewRows.length,
        feed: {
            format,
            pageCount,
            rows: allPreviewRows.length,
            filteredRows: allPreviewRows.length - matchedRows,
            duplicateRows: matchedRows - collected.size
        },
        warnings
    };
}

async function fetchStoreProductsPage(requestJson, username, cookie, page, perPage, objectFlag, bundleFlag) {
    const query = new URLSearchParams({
        object: String(objectFlag),
        bundle: String(bundleFlag),
        page: String(page),
        perPage: String(perPage),
        sortBy: "position"
    });

    const url = `https://www.myminifactory.com/api/users/${encodeURIComponent(username)}/store/products?${query.toString()}`;
    return fetchJson(requestJson, url, cookie);
}

function emitCatalogProgress(onProgress, payload) {
    if (typeof onProgress === "function") {
        onProgress(payload);
    }
}

async function fetchAllStoreProducts(requestJson, username, cookie, sleep, pageDelayMs, batchSize, onProgress) {
    const collected = new Map();
    const warnings = [];
    const modes = [
        { object: 1, bundle: 0, label: "store-objects" },
        { object: 0, bundle: 1, label: "store-bundles" }
    ];

    for (const mode of modes) {
        let page = 1;
        let total = Infinity;
        let estimatedPages = null;

        while (collected.size < total) {
            if (page > 1) {
                await sleep(pageDelayMs);
            }

            emitCatalogProgress(onProgress, {
                phase: "store",
                mode: mode.label,
                page,
                totalPages: estimatedPages,
                collected: collected.size,
                message: estimatedPages
                    ? `Store listing (${mode.label}): page ${page} of ~${estimatedPages}…`
                    : `Store listing (${mode.label}): page ${page}…`
            });

            const response = await fetchStoreProductsPage(
                requestJson,
                username,
                cookie,
                page,
                batchSize,
                mode.object,
                mode.bundle
            );

            if (response.statusCode !== 200 || !response.json || typeof response.json !== "object") {
                warnings.push(`${mode.label} page ${page} returned HTTP ${response.statusCode || 0}.`);
                break;
            }

            const products = Array.isArray(response.json.products) ? response.json.products : [];
            const pageTotal = Number(response.json.totalProducts ?? response.json.total ?? 0);
            total = pageTotal > 0 ? pageTotal : collected.size + products.length;
            if (pageTotal > 0 && batchSize > 0) {
                estimatedPages = Math.ceil(pageTotal / batchSize);
            }

            const pageItems = products
                .map(extractCatalogItemFromStoreProduct)
                .filter(Boolean);

            mergeCatalogItems(collected, pageItems, mode.label);

            if (products.length === 0 || products.length < batchSize) {
                break;
            }

            page += 1;
            if (page > 500) {
                warnings.push(`${mode.label} pagination stopped after 500 pages (safety cap).`);
                break;
            }
        }
    }

    return {
        ok: collected.size > 0,
        items: [...collected.values()],
        warnings
    };
}



// Build the Browse-Creators index from an authenticated library catalog.
// Pure function over catalog items: creators are deduplicated by their
// numeric MMF creator ID, model counts come from the deduplicated owned
// models, names fall back to the username, and the list is sorted
// alphabetically (case-insensitive, ties by numeric ID).
function extractCreatorIndex(items) {
    const byCreatorId = new Map();
    for (const item of Array.isArray(items) ? items : []) {
        if (!item || typeof item !== "object") continue;
        const creatorId = String(item.creatorId === undefined || item.creatorId === null ? "" : item.creatorId).trim();
        if (!/^\d+$/.test(creatorId)) {
            // A row without a usable creator ID cannot be selected; skip it
            // rather than inventing an identity.
            continue;
        }
        const name = String(item.creatorName || "").trim();
        const username = String(item.creatorUsername || "").trim();
        const existing = byCreatorId.get(creatorId);
        if (existing) {
            existing.modelCount += 1;
            if (!existing.name && name) existing.name = name;
            if (!existing.username && username) existing.username = username;
        } else {
            byCreatorId.set(creatorId, {
                creatorId,
                name: name || username || `Creator ${creatorId}`,
                username,
                modelCount: 1
            });
        }
    }
    return [...byCreatorId.values()].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
        || (Number(a.creatorId) - Number(b.creatorId))
    );
}

// Browse Creators reuses the existing authenticated catalog retrieval
// (account verification, paginated data-library feed, progress events) —
// no new endpoints. The whole owned library is required once to discover
// the creators; completeness is reported honestly from the retrieval
// warnings so a partially loaded index is never presented as complete.
async function resolveCreatorIndex(options = {}) {
    const result = await resolveOwnCatalog({
        ...options,
        catalogLoadMode: "library",
        creatorIdFilter: ""
    });
    if (!result || !result.ok) {
        return result;
    }
    return {
        ok: true,
        mmfId: result.mmfId,
        username: result.username,
        creators: extractCreatorIndex(result.items),
        complete: (result.warnings || []).length === 0,
        warnings: result.warnings || [],
        libraryRawCount: result.libraryRawCount || 0,
        sourcesUsed: result.sourcesUsed || []
    };
}

// Session-scoped catalog result cache. Loading a large catalog is expensive;
// switching back to a previously loaded creator within the same
// authenticated session must not re-fetch the whole library. Entries are
// keyed by session generation, load mode and creator filter, so a session
// change naturally misses; the cache holds only scrubbed, credential-free
// result objects.
function createCatalogCache({ maxEntries = 8 } = {}) {
    const entries = new Map();
    function key({ sessionRevision, catalogLoadMode, creatorIdFilter }) {
        const mode = normalizeCatalogLoadMode(catalogLoadMode);
        const creator = normalizeCreatorIdFilter(creatorIdFilter) || "own";
        return `${sessionRevision}:${mode}:${creator}`;
    }
    return {
        key,
        get(cacheKey) {
            if (!entries.has(cacheKey)) return null;
            const value = entries.get(cacheKey);
            // Refresh recency for simple LRU eviction.
            entries.delete(cacheKey);
            entries.set(cacheKey, value);
            return value;
        },
        set(cacheKey, value) {
            if (entries.has(cacheKey)) entries.delete(cacheKey);
            entries.set(cacheKey, value);
            while (entries.size > maxEntries) {
                entries.delete(entries.keys().next().value);
            }
        },
        clear() {
            entries.clear();
        },
        get size() {
            return entries.size;
        }
    };
}

async function resolveOwnCatalog({
    requestJson,
    sleep,
    cookie,
    medusaJwt,
    medusaPublishableKey,
    catalogLoadMode,
    creatorIdFilter,
    expectedMmfId,
    checkAccount,
    rateLimits,
    onProgress
}) {
    const loadMode = normalizeCatalogLoadMode(catalogLoadMode);
    const normalizedCreatorIdFilter = normalizeCreatorIdFilter(creatorIdFilter);

    if (loadMode === "creator" && !normalizedCreatorIdFilter) {
        return {
            ok: false,
            message: "Creator ID filter is required when using creator mode."
        };
    }

    const pageDelayMs = rateLimits.catalogPageDelayMs || 800;

    emitCatalogProgress(onProgress, {
        phase: "account",
        message: "Verifying MyMiniFactory account…"
    });

    const meResponse = await requestMmfJson(requestJson, "customer-profile", CUSTOMER_PROFILE_URL, {
        headers: {
            "User-Agent": MMF_USER_AGENT,
            Accept: "application/json",
            Authorization: `Bearer ${medusaJwt}`,
            "x-publishable-api-key": medusaPublishableKey
        }
    });

    const accountCheck = checkAccount?.(meResponse);
    if (accountCheck && !accountCheck.valid) {
        return { ok: false, message: accountCheck.message };
    }

    if (meResponse.statusCode !== 200 || meResponse.truncated || !meResponse.json || typeof meResponse.json !== "object") {
        return {
            ok: false,
            message: `/store/customers/me returned HTTP ${meResponse.statusCode}.`
        };
    }

    const profile = extractMmfCustomerProfile(meResponse.json);
    if (!/^\d+$/.test(profile.mmfId)) {
        return {
            ok: false,
            message: "Could not read customer.metadata.mmf_id from /store/customers/me response."
        };
    }

    if (expectedMmfId && profile.mmfId !== expectedMmfId) {
        return { ok: false, message: "The verified account changed. Capture a fresh session before continuing." };
    }

    await sleep(rateLimits.medusaApiDelayMs || 2000);

    const merged = new Map();
    const warnings = [];
    const sourcesUsed = [];
    let libraryRawCount = 0;

    const previewsResult = await fetchAllObjectPreviews(
        requestJson,
        cookie,
        profile.mmfId,
        loadMode,
        normalizedCreatorIdFilter,
        sleep,
        pageDelayMs,
        rateLimits,
        onProgress
    );

    if (!previewsResult.ok) {
        return {
            ok: false,
            reason: previewsResult.reason,
            message: previewsResult.message || "Failed to load objectPreviews."
        };
    }

    warnings.push(...previewsResult.warnings);
    libraryRawCount = previewsResult.rawEntryCount || 0;

    mergeCatalogItems(merged, previewsResult.items, "objectPreviews");
    sourcesUsed.push("objectPreviews");

    const items = [...merged.values()]
        .map((entry) => ({
            id: entry.id,
            name: entry.name || "",
            creatorId: entry.creatorId || "",
            creatorName: entry.creatorName || "",
            creatorUsername: entry.creatorUsername || ""
        }))
        .sort((a, b) => Number(a.id) - Number(b.id));

    const ids = items.map((item) => item.id);

    const modeLabels = {
        listing: "models you created",
        library: "data-library feed",
        creator: `creator filtered (${normalizedCreatorIdFilter})`
    };

    emitCatalogProgress(onProgress, {
        phase: "done",
        collected: ids.length,
        message: `Catalog ready: ${ids.length.toLocaleString()} model(s) (${modeLabels[loadMode] || loadMode}).`
    });

    return {
        ok: true,
        feed: previewsResult.feed,
        mmfId: profile.mmfId,
        username: profile.username,
        catalogLoadMode: loadMode,
        creatorIdFilter: normalizedCreatorIdFilter,
        items,
        ids,
        totalCount: items.length,
        ownedCount: items.length,
        libraryRawCount,
        sourcesUsed,
        warnings,
        message: ""
    };
}

module.exports = {
    resolveOwnCatalog,
    createCatalogCache,
    extractCreatorIndex,
    resolveCreatorIndex,
    extractMmfCustomerProfile,
    normalizeCatalogLoadMode,
    CATALOG_LOAD_MODES
};
