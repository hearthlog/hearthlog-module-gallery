<script lang="ts">
    import { onMount, tick, untrack } from 'svelte';
    import { MediaQuery } from 'svelte/reactivity';
    import { page } from '$app/state';
    import { afterNavigate, goto } from '$app/navigation';
    import {
        Button,
        CommandConfirmDialog,
        CommandModal,
        CommandOnly,
        DataPlaceholder,
        EmptyState,
        HeaderGlance,
        MobilePageAction,
        Notice,
        PageDataStatus,
        PageHeader,
        PageSheet,
        SearchField,
        SegmentedControl,
        Select,
        SelectionDock,
        type SelectionDockConfirm,
    } from "@hearthlog/sdk/ui";
    import GalleryTimeline, { type GalleryOpening, type GalleryTimelineSource } from '../components/gallery/GalleryTimeline.svelte';
    import { formatMonthParts, formatPhotoCount } from '../gallery/format.js';
    import { movePhoto } from '../components/gallery/photo-motion.js';
    import PhotoViewer from '../components/gallery/PhotoViewer.svelte';
    import AlbumSection from '../components/gallery/AlbumSection.svelte';
    import PublicationManager, { type PublicationSource } from '../components/gallery/PublicationManager.svelte';
    import {
        appClock,
        getDeviceSetting as kvGet,
        keepPageData,
        longPress,
        notify,
        phoneHeader,
        providePageResource,
        refreshPageData,
        requireActiveContext,
        runCommandAction,
        setDeviceSetting as kvSet,
        tenant,
    } from '@hearthlog/sdk/runtime';
    import {
        executeLocalCommand,
        galleryPhotoCommands,
        queryDatabase,
        type AddGalleryAlbumPhotoEvent,
        type GalleryPhoto,
        type RemoveGalleryPhotoEvent,
        type UpdateGalleryPhotoEvent,
    } from '@hearthlog/sdk/data';
    import { formatNumber } from '@hearthlog/sdk/format';
    import {
        discardStagedGalleryOriginal,
        galleryLocalStorageStats,
        stageGalleryOriginal,
        triggerGalleryTransfers,
        type GalleryFileScope,
    } from '../gallery/file-store.js';
    import { readPhotoMetadata } from '../gallery/exif.js';
    import { exportGalleryBackup, restoreGalleryBackup } from '../gallery/backup.js';
    import { readGalleryArchive } from '../gallery/backup-archive.js';
    import { GALLERY_DENSITY_KEY, parseGalleryDensity, type GalleryDensity } from '../gallery/timeline.js';
    import { gallerySelectionToken, readGallerySelection, writeGallerySelection } from '../gallery/selection.js';
    import type { GalleryAlbumSummary, GalleryFilter, GallerySummary } from '../data/gallery.js';
    import IconArchive from '~icons/mdi/archive-arrow-down-outline';
    import IconCloudUpload from '~icons/mdi/cloud-upload-outline';
    import IconImage from '~icons/mdi/image-multiple-outline';
    import IconPlus from '~icons/mdi/plus';

    interface GalleryPageData {
        summary: GallerySummary;
        tenantId: string;
        logId: string;
    }

    let { data: routeData } = $props();
    const resource = $derived(routeData.pageResource);
    const kept = keepPageData<GalleryPageData>(() => resource);
    providePageResource(() => kept.display);
    const data = $derived(kept.data);

    const phone = new MediaQuery('max-width: 767px');

    type GalleryTab = 'photos' | 'favorites' | 'albums' | 'shared';
    function tabFrom(url: URL): GalleryTab {
        const value = url.searchParams.get('tab');
        return value === 'shared' || value === 'albums' || value === 'favorites' ? value : 'photos';
    }
    let tab = $state<GalleryTab>(tabFrom(page.url));
    afterNavigate(({ to }) => {
        if (!to) return;
        const next = tabFrom(to.url);
        if (next === tab) return;
        tab = next;
        albumId = to.url.searchParams.get('album') ?? '';
        selectionToken = '';
        selectedPhotoIds = new Set();
        dockConfirm = null;
        opening = 'start';
    });

    let albumId = $state(page.url.searchParams.get('album') ?? '');
    let albumSelecting = $state(false);
    let createAlbumOpen = $state(false);
    let publishSource = $state<PublicationSource | null>(null);
    let selectionToken = $state(gallerySelectionToken(page.url.searchParams));
    const selectMode = $derived(Boolean(selectionToken));
    let selectedPhotoIds = $state<Set<string>>(new Set());
    let dockConfirm = $state<SelectionDockConfirm | null>(null);
    let albumChoices = $state<GalleryAlbumSummary[]>([]);
    let selectedAlbumId = $state('');
    let addAlbumOpen = $state(false);
    let addAlbumLoading = $state(false);
    let selectionBusy = $state(false);
    let selectionError = $state('');
    let pendingAlbumEvents: AddGalleryAlbumPhotoEvent[] | null = null;
    let pendingAlbumSubmissionId = '';
    let query = $state(page.url.searchParams.get('q') ?? '');
    let selectedId = $state(page.url.searchParams.get('photo') ?? '');
    let selected = $state<GalleryPhoto | null>(null);
    /** The timeline a photo was opened from; the viewer's arrows stay within it. */
    let viewerFilter = $state<GalleryFilter>({});
    let busy = $state(false);
    let importProgress = $state('');
    let importError = $state('');
    let removeOpen = $state(false);
    let glanceOpen = $state(false);
    let backupOpen = $state(false);
    let backupBusy = $state(false);
    let backupStatus = $state('');
    let backupError = $state('');
    let restoreFile = $state<File | null>(null);
    let restoreCounts = $state<{ photos: number; albums: number } | null>(null);
    let localStats = $state<{ files: number; bytes: number; pending: number } | null>(null);
    let dragDepth = $state(0);
    let fileInput: HTMLInputElement;

    // ---------------------------------------------------------------- the timeline

    const filter = $derived<GalleryFilter>({ query: query.trim(), favoritesOnly: tab === 'favorites' });
    let source = $state.raw<GalleryTimelineSource | null>(null);
    let hydratedKey = '';
    let timeline = $state<ReturnType<typeof GalleryTimeline>>();
    let albumSection = $state<ReturnType<typeof AlbumSection>>();
    let opening = $state<GalleryOpening>(page.url.searchParams.get('month') ?? 'start');
    let density = $state<GalleryDensity>(1);
    let revealAfterLoad: GalleryPhoto | null = null;

    onMount(() => {
        void kvGet<unknown>(GALLERY_DENSITY_KEY).then((stored) => (density = parseGalleryDensity(stored))).catch(() => undefined);
    });

    function changeDensity(next: GalleryDensity) {
        density = next;
        void kvSet(GALLERY_DENSITY_KEY, next).catch(() => undefined);
    }

    // Hydrate immediately from `data.summary` on initial load; query SQLite when filter or revision changes.
    $effect(() => {
        if (kept.loading || tab === 'albums' || tab === 'shared') return;
        const current = filter;
        const rev = kept.revision;
        const initialQuery = (page.url.searchParams.get('q') ?? '').trim();
        const initialFav = tabFrom(page.url) === 'favorites';
        const key = `${rev}:${current.query ?? ''}:${current.favoritesOnly ? 1 : 0}`;
        if (!hydratedKey && current.query === initialQuery && Boolean(current.favoritesOnly) === initialFav && data.tenantId) {
            hydratedKey = key;
            source = { filter: current, summary: data.summary };
            return;
        }
        if (key === hydratedKey && source) return;
        let cancelled = false;
        void queryDatabase((repositories) => repositories.gallery.summary(current)).then((summary) => {
            if (!cancelled) {
                hydratedKey = key;
                source = { filter: current, summary };
            }
        }).catch(() => {
            if (!cancelled) notify.error('Could not load photos');
        });
        return () => { cancelled = true; };
    });

    $effect(() => {
        if (!source || !revealAfterLoad) return;
        const photo = revealAfterLoad;
        revealAfterLoad = null;
        void tick().then(() => timeline?.revealPhoto(photo));
    });

    // Load local transfer stats when the glance popover opens.
    $effect(() => {
        if (!glanceOpen || !data.tenantId) return;
        let cancelled = false;
        void galleryLocalStorageStats().then((stats) => {
            if (!cancelled) localStats = stats;
        }).catch(() => undefined);
        return () => { cancelled = true; };
    });

    // Handle shortcut URL params (?add=1, ?newAlbum=1).
    let handledShortcut = '';
    $effect(() => {
        const key = page.url.search;
        if (kept.loading || key === handledShortcut) return;
        const params = page.url.searchParams;
        if (params.get('add') !== '1' && params.get('newAlbum') !== '1') return;
        handledShortcut = key;
        untrack(() => {
            if (params.get('newAlbum') === '1') {
                tab = 'albums';
                albumId = '';
                runCommandAction(() => (createAlbumOpen = true));
            } else if (params.get('add') === '1') {
                runCommandAction(() => fileInput?.click());
            }
            const next = new URL(window.location.href);
            next.searchParams.delete('add');
            next.searchParams.delete('newAlbum');
            void goto(`${next.pathname}${next.search}${next.hash}`, { shallow: true, replace: true, state: page.state });
        });
    });

    const shownSummary = $derived(source?.summary ?? data.summary);
    const totalShown = $derived(shownSummary.count);
    const beginning = $derived.by(() => {
        const oldest = shownSummary.months[shownSummary.months.length - 1];
        if (!oldest) return '';
        const { name, year } = formatMonthParts(oldest.month);
        if (source?.filter.query) return `${formatPhotoCount(shownSummary.count)} matching “${source.filter.query}”`;
        return `${source?.filter.favoritesOnly ? `${shownSummary.count} ${shownSummary.count === 1 ? 'favorite' : 'favorites'}` : formatPhotoCount(shownSummary.count)} since ${name} ${year}`;
    });

    // Phone selection header bar for Photos / Favorites.
    $effect(() => {
        if (!phone.current || !selectMode || tab === 'albums' || tab === 'shared') return;
        const count = selectedPhotoIds.size;
        phoneHeader.selection = {
            label: count === 0 ? 'Select' : `${count} selected`,
            onCancel: cancelSelection,
        };
        return () => { phoneHeader.selection = null; };
    });

    let addressTimer: ReturnType<typeof setTimeout> | undefined;
    function followMonth(month: string) {
        clearTimeout(addressTimer);
        addressTimer = setTimeout(() => {
            const url = new URL(window.location.href);
            if (url.searchParams.get('month') === month || (url.searchParams.get('tab') ?? 'photos') !== (tab === 'photos' ? 'photos' : tab)) return;
            url.searchParams.set('month', month);
            goto(url, { shallow: true, replace: true, state: page.state });
        }, 250);
    }
    $effect(() => () => clearTimeout(addressTimer));

    onMount(() => {
        const sync = () => {
            const url = new URL(window.location.href);
            tab = tabFrom(url);
            albumId = url.searchParams.get('album') ?? '';
            query = url.searchParams.get('q') ?? '';
            selectedId = url.searchParams.get('photo') ?? '';
            selectionToken = gallerySelectionToken(url.searchParams);
        };
        window.addEventListener('popstate', sync);
        return () => window.removeEventListener('popstate', sync);
    });

    function updateUrl(name: string, value: string, history: 'push' | 'replace' = 'push') {
        const url = new URL(window.location.href);
        if (value) url.searchParams.set(name, value); else url.searchParams.delete(name);
        if (history === 'push') goto(url, { shallow: true, state: page.state }); else goto(url, { shallow: true, replace: true, state: page.state });
    }

    function selectTab(value: 'photos' | 'favorites' | 'albums' | 'shared') {
        tab = value;
        selectionToken = '';
        selectedPhotoIds = new Set();
        dockConfirm = null;
        opening = 'start';
        const url = new URL(window.location.href);
        if (value === 'photos') url.searchParams.delete('tab');
        else url.searchParams.set('tab', value);
        url.searchParams.delete('selection');
        url.searchParams.delete('month');
        goto(url, { shallow: true, state: page.state });
    }

    function openAlbum(id: string) {
        albumId = id;
        updateUrl('album', id);
    }

    function openAlbumFromTimeline(id: string) {
        selectTab('albums');
        openAlbum(id);
    }

    function toggleSelectedPhoto(id: string) {
        const next = new Set(selectedPhotoIds);
        if (next.has(id)) next.delete(id); else next.add(id);
        selectedPhotoIds = next;
        if (selectionToken) writeGallerySelection(sessionStorage, data.tenantId, data.logId, selectionToken, next);
    }

    function beginSelection() {
        const token = crypto.randomUUID();
        selectionToken = token;
        selectedPhotoIds = new Set();
        dockConfirm = null;
        writeGallerySelection(sessionStorage, data.tenantId, data.logId, token, selectedPhotoIds);
        updateUrl('selection', token);
    }

    function selectPhoto(id: string) {
        if (!selectMode) beginSelection();
        toggleSelectedPhoto(id);
    }

    function handleLongPress(element: HTMLElement) {
        const id = element.dataset.photoId;
        if (!id) return;
        selectPhoto(id);
    }

    async function selectMonth(month: string, select: boolean) {
        const within = source?.filter ?? filter;
        try {
            const ids = await queryDatabase((repositories) => repositories.gallery.monthPhotoIds(month, within));
            const next = new Set(selectedPhotoIds);
            for (const id of ids) {
                if (select) next.add(id); else next.delete(id);
            }
            selectedPhotoIds = next;
            if (selectionToken) writeGallerySelection(sessionStorage, data.tenantId, data.logId, selectionToken, next);
        } catch { notify.error('Could not select the month'); }
    }

    function cancelSelection() {
        selectionToken = '';
        selectedPhotoIds = new Set();
        dockConfirm = null;
        updateUrl('selection', '');
    }

    function reviewSelected() {
        if (selectedPhotoIds.size === 0) return;
        publishSource = { photoIds: [...selectedPhotoIds], title: 'My photos', description: '' };
        cancelSelection();
    }

    async function favoriteSelection() {
        const ids = [...selectedPhotoIds];
        if (!ids.length || selectionBusy) return;
        selectionBusy = true;
        try {
            const now = Date.now();
            const favorite = tab !== 'favorites';
            const events: UpdateGalleryPhotoEvent[] = ids.map((id, index) => ({
                id: crypto.randomUUID(),
                type: 'GALLERY_PHOTO_UPDATED',
                timestamp: now + index,
                payload: { id, favorite },
            }));
            await executeLocalCommand(events, { submissionId: crypto.randomUUID() });
            await refreshPageData('app:gallery');
            notify.success(
                favorite
                    ? `${ids.length} ${ids.length === 1 ? 'photo' : 'photos'} marked as favorite`
                    : `${ids.length} ${ids.length === 1 ? 'photo' : 'photos'} removed from favorites`,
            );
            cancelSelection();
        } catch {
            notify.error('Could not update favorites');
        } finally {
            selectionBusy = false;
        }
    }

    function requestRemoveSelection() {
        const count = selectedPhotoIds.size;
        if (!count) return;
        dockConfirm = {
            title: `Remove ${count} ${count === 1 ? 'photo' : 'photos'}?`,
            detail: 'Photos leave this log and its albums.',
            action: `Remove ${count}`,
            onConfirm: () => void removeSelection(),
        };
    }

    async function removeSelection() {
        const ids = [...selectedPhotoIds];
        if (!ids.length || selectionBusy) return;
        selectionBusy = true;
        dockConfirm = null;
        try {
            const now = Date.now();
            const events: RemoveGalleryPhotoEvent[] = ids.map((id, index) => ({
                id: crypto.randomUUID(),
                type: 'GALLERY_PHOTO_REMOVED',
                timestamp: now + index,
                payload: { id },
            }));
            await executeLocalCommand(events, { submissionId: crypto.randomUUID() });
            await refreshPageData('app:gallery');
            notify.success(`${ids.length} ${ids.length === 1 ? 'photo' : 'photos'} removed`);
            cancelSelection();
        } catch {
            notify.error('Could not remove selected photos');
        } finally {
            selectionBusy = false;
        }
    }

    $effect(() => {
        const token = selectionToken;
        const tenantId = data.tenantId;
        const logId = data.logId;
        if (!token || !tenantId || !logId) return;
        selectedPhotoIds = readGallerySelection(sessionStorage, tenantId, logId, token);
    });

    async function openAddToAlbum() {
        if (!selectedPhotoIds.size) return;
        addAlbumOpen = true;
        selectionError = '';
        selectedAlbumId = '';
        albumChoices = [];
        addAlbumLoading = true;
        pendingAlbumEvents = null;
        pendingAlbumSubmissionId = '';
        try { albumChoices = await queryDatabase((repositories) => repositories.gallery.albums()); }
        catch { selectionError = 'Albums could not be loaded.'; }
        finally { addAlbumLoading = false; }
    }

    async function addSelectionToAlbum() {
        if (!selectedAlbumId || !selectedPhotoIds.size || selectionBusy) return;
        selectionBusy = true;
        selectionError = '';
        try {
            const photoIds = pendingAlbumEvents
                ? pendingAlbumEvents.map((event) => event.payload.photoId)
                : await queryDatabase((repositories) => repositories.gallery.addableAlbumPhotoIds(selectedAlbumId, [...selectedPhotoIds]));
            if (photoIds.length === 0) {
                notify.info('These photos are already in the album');
            } else {
                const now = Date.now();
                pendingAlbumEvents ??= photoIds.map((photoId, index) => ({
                    id: crypto.randomUUID(), type: 'GALLERY_ALBUM_PHOTO_ADDED', timestamp: now + index,
                    payload: { id: crypto.randomUUID(), albumId: selectedAlbumId, photoId, addedAt: new Date(now + index).toISOString() },
                }));
                pendingAlbumSubmissionId ||= crypto.randomUUID();
                await executeLocalCommand(pendingAlbumEvents, { submissionId: pendingAlbumSubmissionId });
                await refreshPageData('app:gallery');
                notify.success(photoIds.length === 1 ? 'Photo added to album' : `${photoIds.length} photos added to album`);
            }
            addAlbumOpen = false;
            pendingAlbumEvents = null;
            pendingAlbumSubmissionId = '';
            cancelSelection();
        } catch (cause) { selectionError = cause instanceof Error ? cause.message : 'Photos could not be added.'; }
        finally { selectionBusy = false; }
    }

    function setQuery(value: string) {
        query = value;
        opening = 'start';
        updateUrl('q', value.trim(), 'replace');
    }

    function openPhoto(id: string, within: GalleryFilter = source?.filter ?? filter) {
        viewerFilter = within;
        selectedId = id;
        updateUrl('photo', id);
    }

    function closePhoto(returnToGrid = true) {
        const photo = selected;
        if (photo && returnToGrid) movePhoto(photo.id, false);
        selectedId = '';
        updateUrl('photo', '', 'replace');
        if (photo) void tick().then(() => (tab === 'albums' ? albumSection : timeline)?.revealPhoto(photo));
    }

    $effect(() => {
        if (!selectedId || kept.loading) { if (!selectedId) selected = null; return; }
        const id = selectedId;
        void kept.revision;
        let cancelled = false;
        void queryDatabase((repositories) => repositories.gallery.get(id)).then((photo) => {
            if (!cancelled) selected = photo;
        });
        return () => { cancelled = true; };
    });

    async function imageDimensions(file: File): Promise<{ width: number; height: number }> {
        try {
            const image = await createImageBitmap(file);
            const dimensions = { width: image.width, height: image.height };
            image.close();
            return dimensions;
        } catch {
            return { width: 0, height: 0 };
        }
    }

    async function addPhotos(files: FileList | File[] | null) {
        const list = files ? Array.from(files) : [];
        if (!list.length || busy) return;
        busy = true;
        importError = '';
        let added = 0;
        let first: GalleryPhoto | null = null;
        try {
            for (let index = 0; index < list.length; index += 1) {
                const file = list[index];
                importProgress = list.length > 1 ? `Importing ${index + 1} of ${list.length}…` : 'Importing photo…';
                if (!['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(file.type) || file.size === 0 || file.size > 20 * 1024 * 1024) {
                    throw new Error(`${file.name}: use a supported photo up to 20 MiB.`);
                }
                const context = await requireActiveContext();
                const photoId = crypto.randomUUID();
                const fileVersionId = crypto.randomUUID();
                const scope: GalleryFileScope = { tenantId: context.tenantId, logId: context.logId, photoId, fileVersionId };
                const dimensions = await imageDimensions(file);
                const { capturedDay, ...metadata } = readPhotoMetadata(new Uint8Array(await file.arrayBuffer()));
                const now = await appClock.ready();
                const importedAt = now.toISOString();
                const timelineDay = capturedDay || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                await stageGalleryOriginal(scope, file);
                try {
                    await galleryPhotoCommands.create({
                        id: photoId, fileVersionId, filename: file.name, contentType: file.type,
                        byteSize: file.size, ...dimensions, ...metadata, importedAt,
                        timelineDay, caption: '', favorite: false,
                    }, { submissionId: crypto.randomUUID() });
                    first ??= { id: photoId, timeline_day: timelineDay, imported_at: importedAt } as GalleryPhoto;
                } catch (cause) {
                    await discardStagedGalleryOriginal(scope);
                    throw cause;
                }
                added += 1;
            }
            if (tab !== 'photos' || query.trim()) {
                if (query.trim()) setQuery('');
                if (tab !== 'photos') selectTab('photos');
            }
            revealAfterLoad = first;
            await refreshPageData('app:gallery');
            notify.success(added === 1 ? 'Photo saved on this device' : `${added} photos saved on this device`);
            triggerGalleryTransfers();
        } catch (cause) {
            importError = cause instanceof Error ? cause.message : 'Photos could not be saved.';
            if (added) await refreshPageData('app:gallery');
        } finally {
            busy = false;
            importProgress = '';
            if (fileInput) fileInput.value = '';
        }
    }

    function hasFiles(event: DragEvent): boolean {
        return Boolean(event.dataTransfer?.types?.includes('Files'));
    }

    function handleDragEnter(event: DragEvent) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth += 1;
    }

    function handleDragOver(event: DragEvent) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    }

    function handleDragLeave(event: DragEvent) {
        if (!hasFiles(event)) return;
        dragDepth = Math.max(0, dragDepth - 1);
    }

    function handleDrop(event: DragEvent) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth = 0;
        const files = event.dataTransfer?.files;
        if (files?.length) runCommandAction(() => void addPhotos(files));
    }

    async function toggleFavorite() {
        if (!selected || busy) return;
        busy = true;
        try {
            await galleryPhotoCommands.update({ id: selected.id, favorite: !selected.favorite }, { submissionId: crypto.randomUUID() });
            selected = { ...selected, favorite: selected.favorite ? 0 : 1 };
            await refreshPageData('app:gallery');
        } catch { notify.error('Could not update favorite'); }
        finally { busy = false; }
    }

    async function removePhoto() {
        if (!selected || busy) return;
        busy = true;
        try {
            await galleryPhotoCommands.remove({ id: selected.id }, { submissionId: crypto.randomUUID() });
            removeOpen = false;
            selected = null;
            closePhoto();
            await refreshPageData('app:gallery');
            notify.success('Photo removed');
        } catch { notify.error('Could not remove photo'); }
        finally { busy = false; }
    }

    async function previewBackup(file: File | undefined) {
        restoreFile = null;
        restoreCounts = null;
        backupError = '';
        if (!file) return;
        try {
            const { manifest } = await readGalleryArchive(file);
            restoreFile = file;
            restoreCounts = { photos: manifest.photos.length, albums: manifest.albums.length };
        } catch (cause) { backupError = cause instanceof Error ? cause.message : 'Backup could not be read.'; }
    }

    async function downloadBackup() {
        if (backupBusy) return;
        backupBusy = true;
        backupError = '';
        try {
            const count = await exportGalleryBackup((message) => backupStatus = message);
            backupStatus = '';
            notify.success(`${count} ${count === 1 ? 'photo' : 'photos'} backed up`);
        } catch (cause) {
            backupStatus = '';
            if (!(cause instanceof DOMException && cause.name === 'AbortError')) {
                backupError = cause instanceof Error ? cause.message : 'Backup could not be downloaded.';
            }
        } finally { backupBusy = false; }
    }

    async function restoreBackup() {
        if (!restoreFile || backupBusy) return;
        backupBusy = true;
        backupError = '';
        try {
            const result = await restoreGalleryBackup(restoreFile, (message) => backupStatus = message);
            await refreshPageData('app:gallery');
            backupOpen = false;
            backupStatus = '';
            notify.success(`${result.photos} ${result.photos === 1 ? 'photo' : 'photos'} and ${result.albums} ${result.albums === 1 ? 'album' : 'albums'} restored`);
        } catch (cause) {
            await refreshPageData('app:gallery');
            backupStatus = '';
            backupError = cause instanceof Error ? cause.message : 'Backup could not be restored.';
        } finally { backupBusy = false; }
    }

    function handleWindowKeydown(event: KeyboardEvent) {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
        if (selected || backupOpen || addAlbumOpen || createAlbumOpen || removeOpen || publishSource) return;
        if (event.key === 'Escape' && selectMode) {
            event.preventDefault();
            cancelSelection();
            return;
        }
        const target = event.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, [contenteditable='true'], [role='dialog'], [role='menu']")) return;
        if (event.key.toLowerCase() === 'n') {
            event.preventDefault();
            if (tab === 'albums') {
                runCommandAction(() => albumId ? albumSection?.openAddModal() : (createAlbumOpen = true));
            } else if (tab === 'photos' || tab === 'favorites') {
                runCommandAction(() => fileInput?.click());
            }
        }
    }

    const densityOptions = [
        { value: '0', label: 'S' },
        { value: '1', label: 'M' },
        { value: '2', label: 'L' },
    ] as const;
</script>

<svelte:window onkeydown={handleWindowKeydown} />
<svelte:head><title>Gallery | {tenant.title}</title></svelte:head>
<PageDataStatus {resource} />

<div class="stor-sheet-page stor-sheet-page-fill">
    <PageHeader title="Gallery" class="stor-module-header max-md:sr-only">
        <HeaderGlance
            bind:open={glanceOpen}
            testId="gallery-glance"
            title="Gallery library & backup"
            label={tab === 'favorites' ? 'Favorites' : 'Library'}
            value={formatNumber(totalShown)}
            unit={totalShown === 1 ? 'photo' : 'photos'}
            phoneLabel={tab === 'favorites' ? 'Favorites' : 'Photos'}
            phoneValue={formatNumber(totalShown)}
            width="364px"
            more={{ label: 'Backup & restore', run: () => (backupOpen = true) }}
        >
            <div class="space-y-3.5 text-sm">
                <div>
                    <p class="font-semibold text-[var(--stor-ink)]">
                        {beginning || formatPhotoCount(totalShown)}
                    </p>
                    {#if localStats}
                        <p class="mt-1 text-xs text-[var(--stor-muted-text)]">
                            {formatNumber(localStats.files)} cached on this device ({(localStats.bytes / (1024 * 1024)).toFixed(1)} MiB)
                            {#if localStats.pending > 0}
                                · <span class="font-medium text-[var(--stor-warning)]">{localStats.pending} pending upload</span>
                            {/if}
                        </p>
                    {/if}
                </div>
                <div class="pt-3 shadow-[inset_0_1px_0_var(--stor-border)]">
                    <Button variant="secondary" size="sm" class="w-full" onclick={() => { glanceOpen = false; backupOpen = true; }}>
                        <IconArchive class="h-4 w-4" /> Backup & restore archive
                    </Button>
                </div>
            </div>
        </HeaderGlance>

        <CommandOnly>
            {#if tab === 'albums'}
                {#if albumId}
                    <Button class="hidden lg:inline-flex" shortcut="N" onclick={() => albumSection?.openAddModal()}>
                        <IconPlus class="h-4 w-4" /> Add to album
                    </Button>
                {:else}
                    <Button class="hidden lg:inline-flex" shortcut="N" data-dialog-origin={createAlbumOpen || undefined} onclick={() => (createAlbumOpen = true)}>
                        <IconPlus class="h-4 w-4" /> New album
                    </Button>
                {/if}
            {:else if tab === 'photos' || tab === 'favorites'}
                {#if source && source.summary.count > 0}
                    <Button variant="secondary" class="hidden lg:inline-flex" aria-pressed={selectMode} onclick={() => selectMode ? cancelSelection() : beginSelection()}>
                        {selectMode ? 'Cancel selection' : 'Select'}
                    </Button>
                {/if}
                <Button class="hidden lg:inline-flex" shortcut="N" onclick={() => fileInput?.click()} disabled={busy}>
                    <IconPlus class="h-4 w-4" /> Add photos
                </Button>
            {/if}
        </CommandOnly>
    </PageHeader>

    <input
        bind:this={fileInput}
        type="file"
        multiple
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif"
        class="sr-only"
        aria-label="Choose photos"
        onchange={(event) => void addPhotos(event.currentTarget.files)}
    />

    <PageSheet
        label={tab === 'albums' ? 'Albums' : tab === 'shared' ? 'Shared galleries' : 'Photos'}
        fullHeight
        underAction
        class="gallery-sheet"
        ondragenter={handleDragEnter}
        ondragover={handleDragOver}
        ondragleave={handleDragLeave}
        ondrop={handleDrop}
    >
        {#if dragDepth > 0}
            <div class="gallery-drop-overlay" aria-live="polite">
                <IconCloudUpload class="h-10 w-10 text-[var(--stor-accent)]" />
                <p class="text-base font-semibold">Drop photos to import into Gallery</p>
                <p class="text-xs text-[var(--stor-muted-text)]">JPEG, PNG, WebP, or HEIC up to 20 MiB each</p>
            </div>
        {/if}

        {#if importProgress}
            <div class="px-3 pt-2.5 sm:px-4">
                <Notice tone="info" role="status">{importProgress}</Notice>
            </div>
        {/if}
        {#if importError}
            <div class="px-3 pt-2.5 sm:px-4">
                <Notice tone="negative" role="alert">{importError}</Notice>
            </div>
        {/if}

        {#if tab === 'albums'}
            {#if data.tenantId && data.logId}
                <AlbumSection
                    bind:this={albumSection}
                    tenantId={data.tenantId}
                    logId={data.logId}
                    revision={kept.revision}
                    {albumId}
                    {density}
                    onOpenAlbum={openAlbum}
                    onOpenPhoto={openPhoto}
                    openCreate={createAlbumOpen}
                    onCloseCreate={() => (createAlbumOpen = false)}
                    onCreate={() => (createAlbumOpen = true)}
                    onPublish={(album) => (publishSource = {
                        albumId: album.id,
                        title: album.title,
                        description: album.description,
                    })}
                    onSelectingChange={(value) => (albumSelecting = value)}
                />
            {:else}
                <div class="p-4"><DataPlaceholder rows={6} label="Loading albums" /></div>
            {/if}
        {:else if tab === 'shared'}
            {#if data.tenantId && data.logId}
                <PublicationManager
                    tenantId={data.tenantId}
                    logId={data.logId}
                    revision={kept.revision}
                    source={publishSource}
                    showList={true}
                    onCloseSource={() => (publishSource = null)}
                />
            {:else}
                <div class="p-4"><DataPlaceholder rows={4} label="Loading shared galleries" /></div>
            {/if}
        {:else}
            <div class="gallery-sheet-bar shrink-0">
                <SearchField
                    compact
                    shortcut="/"
                    class="min-w-0 flex-1"
                    placeholder="Search captions and filenames…"
                    ariaLabel="Search photos"
                    value={query}
                    onInput={setQuery}
                    onClear={() => setQuery('')}
                />
                <div class="hidden shrink-0 sm:block">
                    <SegmentedControl
                        label="Photo density"
                        size="sm"
                        value={String(density)}
                        options={densityOptions}
                        onChange={(value) => changeDensity(Number(value) as GalleryDensity)}
                    />
                </div>
                {#if source && source.summary.count > 0}
                    <CommandOnly>
                        <Button variant="ghost" size="sm" class="lg:hidden" aria-pressed={selectMode} onclick={() => selectMode ? cancelSelection() : beginSelection()}>
                            {selectMode ? 'Cancel' : 'Select'}
                        </Button>
                    </CommandOnly>
                {/if}
            </div>

            {#if !source}
                <div class="flex-1 p-4"><DataPlaceholder rows={6} label="Loading photos" /></div>
            {:else if source.summary.count === 0}
                <div class="flex flex-1 items-center justify-center p-6">
                    <EmptyState
                        icon={IconImage}
                        title={source.filter.query ? 'No photos match' : tab === 'favorites' ? 'No favorites yet' : 'Your gallery starts here'}
                        description={source.filter.query ? 'Search looks at captions and file names.' : tab === 'favorites' ? 'Mark a photo as a favorite in the viewer.' : 'Add or drop photos here to keep them in your private library.'}
                    >
                        {#if tab === 'photos' && !source.filter.query}
                            <CommandOnly>
                                <Button onclick={() => fileInput?.click()}><IconPlus class="h-4 w-4" /> Add photos</Button>
                            </CommandOnly>
                        {/if}
                    </EmptyState>
                </div>
            {:else}
                <div
                    class="relative min-h-0 flex-1"
                    use:longPress={{ selector: '[data-photo-id]', onLongPress: handleLongPress }}
                >
                    <GalleryTimeline
                        bind:this={timeline}
                        {source}
                        tenantId={data.tenantId}
                        logId={data.logId}
                        revision={kept.revision}
                        {density}
                        {opening}
                        selecting={selectMode}
                        selectedIds={selectedPhotoIds}
                        onOpen={(id) => selectMode ? toggleSelectedPhoto(id) : openPhoto(id)}
                        onSelect={selectPhoto}
                        onSelectMonth={(month, select) => void selectMonth(month, select)}
                        onOpenAlbum={openAlbumFromTimeline}
                        onMonthChange={followMonth}
                    />
                    {#if selectMode}
                        <SelectionDock
                            count={selectedPhotoIds.size}
                            label={`${selectedPhotoIds.size} ${selectedPhotoIds.size === 1 ? 'photo' : 'photos'} selected`}
                            confirm={dockConfirm}
                            onCancelConfirm={() => (dockConfirm = null)}
                            onClear={cancelSelection}
                        >
                            {#snippet actions()}
                                <CommandOnly>
                                    <button type="button" class="stor-dock-action" disabled={selectedPhotoIds.size === 0 || selectionBusy} onclick={() => void openAddToAlbum()}>
                                        Add to album
                                    </button>
                                    <button type="button" class="stor-dock-action" disabled={selectedPhotoIds.size === 0 || selectionBusy} onclick={() => void favoriteSelection()}>
                                        {tab === 'favorites' ? 'Unfavorite' : 'Favorite'}
                                    </button>
                                    <button type="button" class="stor-dock-action stor-dock-action-primary" disabled={selectedPhotoIds.size === 0 || selectionBusy} onclick={reviewSelected}>
                                        Share
                                    </button>
                                    <button type="button" class="stor-dock-action stor-dock-action-danger" disabled={selectedPhotoIds.size === 0 || selectionBusy} onclick={requestRemoveSelection}>
                                        Remove
                                    </button>
                                </CommandOnly>
                            {/snippet}
                        </SelectionDock>
                    {/if}
                </div>
            {/if}
        {/if}
    </PageSheet>
</div>

<MobilePageAction hidden={selectMode || albumSelecting || tab === 'shared'}>
    {#if tab === 'albums'}
        {#if albumId}
            <Button onclick={() => runCommandAction(() => albumSection?.openAddModal())}>
                <IconPlus class="h-4 w-4" /> Add to album
            </Button>
        {:else}
            <Button onclick={() => runCommandAction(() => (createAlbumOpen = true))}>
                <IconPlus class="h-4 w-4" /> New album
            </Button>
        {/if}
    {:else if tab === 'photos' || tab === 'favorites'}
        <Button onclick={() => runCommandAction(() => fileInput?.click())} disabled={busy}>
            <IconPlus class="h-4 w-4" /> Add photos
        </Button>
    {/if}
</MobilePageAction>

{#if tab !== 'shared' && data.tenantId && data.logId}
    <PublicationManager tenantId={data.tenantId} logId={data.logId} revision={kept.revision} source={publishSource} showList={false} onCloseSource={() => (publishSource = null)} />
{/if}

{#if selected && data.tenantId && data.logId}
    <PhotoViewer
        photo={selected}
        tenantId={data.tenantId}
        logId={data.logId}
        filter={viewerFilter}
        revision={kept.revision}
        onClose={closePhoto}
        onNavigate={(id) => openPhoto(id, viewerFilter)}
        onFavorite={() => void toggleFavorite()}
        onCaptionSaved={(caption) => { if (selected) selected = { ...selected, caption }; }}
        onRemove={() => (removeOpen = true)}
        onOpenAlbum={(id) => { closePhoto(false); openAlbumFromTimeline(id); }}
    />
{/if}

<CommandConfirmDialog
    show={removeOpen}
    title="Remove photo?"
    message="The photo leaves this log and its albums. Its original remains available to accepted history and other logs."
    confirmLabel="Remove photo"
    onConfirm={() => void removePhoto()}
    onCancel={() => (removeOpen = false)}
/>

<CommandModal
    show={addAlbumOpen}
    title="Add photos to album"
    onClose={() => { if (!selectionBusy) addAlbumOpen = false; }}
>
    <form
        class="space-y-4"
        onsubmit={(event) => {
            event.preventDefault();
            void addSelectionToAlbum();
        }}
    >
        <p class="text-sm text-[var(--stor-muted-text)]">{selectedPhotoIds.size} {selectedPhotoIds.size === 1 ? 'photo' : 'photos'} selected</p>
        {#if addAlbumLoading}
            <p role="status" class="text-sm text-[var(--stor-muted-text)]">Loading albums…</p>
        {:else if albumChoices.length > 0}
            <Select
                value={selectedAlbumId}
                options={albumChoices.map((album) => ({ value: album.id, label: album.title }))}
                ariaLabel="Album"
                placeholder="Choose an album"
                disabled={selectionBusy}
                onValueChange={(value) => { selectedAlbumId = value; pendingAlbumEvents = null; pendingAlbumSubmissionId = ''; }}
            />
        {:else if !selectionError}
            <p class="text-sm text-[var(--stor-muted-text)]">No albums yet. Create one in Albums first.</p>
        {/if}
        {#if selectionError}<Notice tone="negative" role="alert">{selectionError}</Notice>{/if}
        <div class="flex justify-end"><Button type="submit" disabled={selectionBusy || addAlbumLoading || !selectedAlbumId}>{selectionBusy ? 'Adding…' : 'Add to album'}</Button></div>
    </form>
</CommandModal>

<CommandModal show={backupOpen} title="Gallery backup" onClose={() => { if (!backupBusy) backupOpen = false; }}>
    <div class="space-y-4 text-sm text-[var(--stor-ink)]">
        <p class="text-[var(--stor-muted-text)]">Save your original photos and albums to a private archive. It includes filenames and camera location data when present.</p>
        <Button variant="secondary" disabled={backupBusy} onclick={() => void downloadBackup()}>
            <IconArchive class="h-4 w-4" /> Download backup
        </Button>
        <div class="pt-4 shadow-[inset_0_1px_0_var(--stor-border)]">
            <label class="block font-medium" for="gallery-restore-file">Restore into this log</label>
            <input id="gallery-restore-file" type="file" accept=".tar,application/x-tar" class="mt-2 block w-full text-sm" disabled={backupBusy} onchange={(event) => void previewBackup(event.currentTarget.files?.[0])} />
            {#if restoreCounts}
                <p class="mt-2 text-[var(--stor-muted-text)]">{restoreCounts.photos} {restoreCounts.photos === 1 ? 'photo' : 'photos'} · {restoreCounts.albums} {restoreCounts.albums === 1 ? 'album' : 'albums'}. Restored items receive new IDs.</p>
                <div class="mt-3"><Button disabled={backupBusy || !restoreCounts.photos} onclick={() => runCommandAction(() => void restoreBackup())}>Restore backup</Button></div>
            {/if}
        </div>
        {#if backupStatus}<Notice tone="info" role="status">{backupStatus}</Notice>{/if}
        {#if backupError}<Notice tone="negative" role="alert">{backupError}</Notice>{/if}
    </div>
</CommandModal>
