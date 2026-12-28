<script lang="ts">
    import { untrack } from 'svelte';
    import { MediaQuery } from 'svelte/reactivity';
    import { DropdownMenu } from 'bits-ui';
    import { queryDatabase } from '@hearthlog/sdk/data';
    import type { GalleryAlbumSummary, GalleryFilter } from '../../data/gallery.js';
    import type { GalleryAlbum, GalleryPhoto } from '@hearthlog/sdk/data';
    import type { AddGalleryAlbumPhotoEvent, RemoveGalleryAlbumPhotoEvent } from '@hearthlog/sdk/data';
    import { galleryAlbumCommands } from '@hearthlog/sdk/data';
    import { executeLocalCommand } from '@hearthlog/sdk/data';
    import { longPress, notify, phoneHeader, refreshPageData } from '@hearthlog/sdk/runtime';
    import {
        Button,
        CommandConfirmDialog,
        CommandModal,
        CommandOnly,
        EmptyState,
        Field,
        Input,
        SearchField,
        SelectionDock,
        type SelectionDockConfirm,
    } from "@hearthlog/sdk/ui";
    import AlbumCard from './AlbumCard.svelte';
    import PhotoThumb from './PhotoThumb.svelte';
    import GalleryTimeline, { type GalleryTimelineSource } from './GalleryTimeline.svelte';
    import type { GalleryDensity } from '../../gallery/timeline.js';
    import IconPlus from '~icons/mdi/plus';
    import IconArrowLeft from '~icons/mdi/arrow-left';
    import IconCheck from '~icons/mdi/check';
    import IconCheckboxMultiple from '~icons/mdi/checkbox-multiple-marked-outline';
    import IconDots from '~icons/mdi/dots-horizontal';
    import IconImage from '~icons/mdi/image-multiple-outline';
    import IconPencil from '~icons/mdi/pencil-outline';
    import IconShare from '~icons/mdi/share-variant-outline';
    import IconTrash from '~icons/mdi/trash-can-outline';

    let {
        tenantId, logId, revision, albumId, density, onOpenAlbum, onOpenPhoto,
        openCreate, onCloseCreate, onCreate, onPublish, onSelectingChange,
    }: {
        tenantId: string;
        logId: string;
        revision: number;
        albumId: string;
        density: GalleryDensity;
        onOpenAlbum: (id: string) => void;
        onOpenPhoto: (id: string, filter: GalleryFilter) => void;
        openCreate: boolean;
        onCloseCreate: () => void;
        onCreate: () => void;
        onPublish: (album: GalleryAlbum) => void;
        onSelectingChange?: (selecting: boolean) => void;
    } = $props();

    const phone = new MediaQuery('max-width: 767px');

    let albums = $state<GalleryAlbumSummary[]>([]);
    let album = $state<GalleryAlbum | null>(null);
    /** The album's own timeline, newest first like Photos. */
    let source = $state.raw<GalleryTimelineSource | null>(null);
    let timeline = $state<ReturnType<typeof GalleryTimeline>>();
    const photoCount = $derived(source?.summary.count ?? 0);
    let candidates = $state<Array<GalleryPhoto & { in_album: number }>>([]);
    let selectedCandidates = $state<Set<string>>(new Set());
    let selectedMembers = $state<Set<string>>(new Set());
    let selectMode = $state(false);
    let dockConfirm = $state<SelectionDockConfirm | null>(null);
    let addOpen = $state(false);
    let editOpen = $state(false);
    let deleteOpen = $state(false);
    let title = $state('');
    let description = $state('');
    let chooseQuery = $state('');
    let busy = $state(false);
    let error = $state('');
    let loadingCandidates = $state(false);
    let candidatesMore = $state(false);

    $effect(() => {
        onSelectingChange?.(Boolean(albumId && selectMode));
    });

    // Reset selection when switching albums or leaving album detail.
    $effect(() => {
        void albumId;
        selectMode = false;
        selectedMembers = new Set();
        dockConfirm = null;
    });

    // Phone selection header bar inside an album.
    $effect(() => {
        if (!phone.current || !albumId || !selectMode) return;
        const count = selectedMembers.size;
        phoneHeader.selection = {
            label: count === 0 ? 'Select' : `${count} selected`,
            onCancel: clearSelection,
        };
        return () => { phoneHeader.selection = null; };
    });

    $effect(() => {
        if (!tenantId || !logId) return;
        void revision;
        let cancelled = false;
        void queryDatabase((repositories) => repositories.gallery.albums()).then((result) => {
            if (!cancelled) albums = result;
        }).catch(() => { if (!cancelled) notify.error('Could not load albums'); });
        return () => { cancelled = true; };
    });

    $effect(() => {
        const id = albumId;
        if (!id || !tenantId || !logId) { album = null; source = null; return; }
        void revision;
        let cancelled = false;
        const filter: GalleryFilter = { albumId: id };
        void queryDatabase(async (repositories) => ({
            album: await repositories.gallery.album(id),
            summary: await repositories.gallery.summary(filter),
        })).then((result) => {
            if (cancelled) return;
            album = result.album;
            source = { filter, summary: result.summary };
        }).catch(() => { if (!cancelled) notify.error('Could not load album'); });
        return () => { cancelled = true; };
    });

    $effect(() => {
        if (!addOpen || !albumId) return;
        const id = albumId;
        const search = chooseQuery;
        void revision;
        let cancelled = false;
        candidates = [];
        candidatesMore = false;
        void queryDatabase((repositories) => repositories.gallery.selectablePhotos(id, search)).then((result) => {
            if (!cancelled) { candidates = result; candidatesMore = result.length === 100; }
        }).catch(() => { if (!cancelled) notify.error('Could not load photos'); });
        return () => { cancelled = true; };
    });

    export function openAddModal(): void {
        if (!album) return;
        selectedCandidates = new Set();
        chooseQuery = '';
        addOpen = true;
    }

    /** Brings a photo back into view after the viewer closes. */
    export function revealPhoto(photo: GalleryPhoto): void {
        void timeline?.revealPhoto(photo);
    }

    function clearSelection() {
        selectMode = false;
        selectedMembers = new Set();
        dockConfirm = null;
    }

    function toggleCandidate(id: string) {
        const next = new Set(selectedCandidates);
        if (next.has(id)) next.delete(id); else next.add(id);
        selectedCandidates = next;
    }

    function toggleMember(id: string) {
        const next = new Set(selectedMembers);
        if (next.has(id)) next.delete(id); else next.add(id);
        selectedMembers = next;
    }

    function handleLongPress(element: HTMLElement) {
        const id = element.dataset.photoId;
        if (!id) return;
        selectMode = true;
        toggleMember(id);
    }

    async function selectMonth(month: string, select: boolean) {
        if (!source) return;
        const within = source.filter;
        try {
            const ids = await queryDatabase((repositories) => repositories.gallery.monthPhotoIds(month, within));
            const next = new Set(selectedMembers);
            for (const id of ids) {
                if (select) next.add(id); else next.delete(id);
            }
            selectedMembers = next;
        } catch { notify.error('Could not select the month'); }
    }

    function beginCreate() { title = ''; description = ''; error = ''; }
    $effect(() => { if (openCreate) untrack(beginCreate); });

    function beginEdit() {
        if (!album) return;
        title = album.title;
        description = album.description;
        error = '';
        editOpen = true;
    }

    async function saveAlbum(edit: boolean) {
        if (busy) return;
        const cleanTitle = title.trim();
        if (!cleanTitle) { error = 'Enter an album name.'; return; }
        busy = true;
        error = '';
        try {
            if (edit && album) {
                await galleryAlbumCommands.update({ id: album.id, title: cleanTitle, description: description.trim() }, { submissionId: crypto.randomUUID() });
                editOpen = false;
            } else {
                const id = crypto.randomUUID();
                await galleryAlbumCommands.create({ id, title: cleanTitle, description: description.trim(), coverPhotoId: '' }, { submissionId: crypto.randomUUID() });
                onCloseCreate();
                onOpenAlbum(id);
            }
            await refreshPageData('app:gallery');
            notify.success(edit ? 'Album updated' : 'Album created');
        } catch (cause) { error = cause instanceof Error ? cause.message : 'Album could not be saved.'; }
        finally { busy = false; }
    }

    async function removeAlbum() {
        if (!album || busy) return;
        busy = true;
        try {
            await galleryAlbumCommands.remove({ id: album.id }, { submissionId: crypto.randomUUID() });
            deleteOpen = false;
            onOpenAlbum('');
            await refreshPageData('app:gallery');
            notify.success('Album removed');
        } catch { notify.error('Could not remove album'); }
        finally { busy = false; }
    }

    async function addSelected() {
        if (!album || selectedCandidates.size === 0 || busy) return;
        busy = true;
        try {
            const now = Date.now();
            const events: AddGalleryAlbumPhotoEvent[] = [...selectedCandidates].map((photoId, index) => ({
                id: crypto.randomUUID(), type: 'GALLERY_ALBUM_PHOTO_ADDED', timestamp: now + index,
                payload: { id: crypto.randomUUID(), albumId: album!.id, photoId, addedAt: new Date(now + index).toISOString() },
            }));
            await executeLocalCommand(events, { submissionId: crypto.randomUUID() });
            selectedCandidates = new Set();
            addOpen = false;
            await refreshPageData('app:gallery');
            notify.success(events.length === 1 ? 'Photo added to album' : `${events.length} photos added to album`);
        } catch (cause) { notify.error(cause instanceof Error ? cause.message : 'Could not add photos to album'); }
        finally { busy = false; }
    }

    function requestRemoveSelected() {
        const count = selectedMembers.size;
        if (!album || count === 0) return;
        dockConfirm = {
            title: `Remove ${count} ${count === 1 ? 'photo' : 'photos'} from album?`,
            detail: 'Photos stay in your library.',
            action: `Remove ${count}`,
            onConfirm: () => void removeSelected(),
        };
    }

    async function removeSelected() {
        if (!album || selectedMembers.size === 0 || busy) return;
        busy = true;
        dockConfirm = null;
        try {
            const memberships = await queryDatabase((repositories) => repositories.gallery.membershipsForPhotos(album!.id, [...selectedMembers]));
            const now = Date.now();
            const events: RemoveGalleryAlbumPhotoEvent[] = memberships.map((member, index) => ({
                id: crypto.randomUUID(), type: 'GALLERY_ALBUM_PHOTO_REMOVED', timestamp: now + index,
                payload: { id: member.id },
            }));
            if (events.length) await executeLocalCommand(events, { submissionId: crypto.randomUUID() });
            clearSelection();
            await refreshPageData('app:gallery');
            notify.success('Removed from album');
        } catch { notify.error('Could not remove photos from album'); }
        finally { busy = false; }
    }

    async function loadMoreCandidates() {
        if (!albumId || candidates.length === 0 || loadingCandidates) return;
        const last = candidates[candidates.length - 1];
        const id = albumId;
        const search = chooseQuery;
        loadingCandidates = true;
        try {
            const next = await queryDatabase((repositories) => repositories.gallery.selectablePhotos(id, search, {
                day: last.timeline_day, importedAt: last.imported_at, id: last.id,
            }));
            if (id === albumId && search === chooseQuery) {
                candidates = [...candidates, ...next];
                candidatesMore = next.length === 100;
            }
        } catch { notify.error('Could not load more photos'); }
        finally { loadingCandidates = false; }
    }

    function handleKeydown(event: KeyboardEvent) {
        if (event.key === 'Escape' && selectMode && !addOpen && !editOpen && !deleteOpen) {
            clearSelection();
        }
    }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if albumId}
    {#if album}
        <div class="gallery-sheet-bar shrink-0">
            <Button variant="ghost" size="icon" aria-label="All albums" onclick={() => onOpenAlbum('')}>
                <IconArrowLeft class="h-5 w-5" />
            </Button>
            <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                    <h2 class="stor-serif-title truncate text-xl text-[var(--stor-ink)] sm:text-2xl">{album.title}</h2>
                    <span class="text-xs font-medium tabular-nums text-[var(--stor-muted-text)]">
                        {photoCount} {photoCount === 1 ? 'photo' : 'photos'}
                    </span>
                </div>
                {#if album.description}
                    <p class="mt-0.5 truncate text-xs text-[var(--stor-muted-text)]">{album.description}</p>
                {/if}
            </div>
            <CommandOnly>
                <div class="flex shrink-0 items-center gap-1.5">
                    <Button variant="secondary" size="sm" class="hidden sm:inline-flex" onclick={openAddModal}>
                        <IconPlus class="h-4 w-4" /> Add photos
                    </Button>
                    {#if photoCount > 0}
                        <Button variant="ghost" size="sm" class="hidden md:inline-flex" onclick={() => onPublish(album!)}>
                            <IconShare class="h-4 w-4" /> Publish
                        </Button>
                    {/if}
                    <DropdownMenu.Root>
                        <DropdownMenu.Trigger
                            class="inline-flex h-9 w-9 items-center justify-center rounded-xl text-[var(--stor-muted-text)] hover:bg-[var(--stor-surface-muted)] hover:text-[var(--stor-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--stor-focus)]"
                            aria-label="Album actions"
                        >
                            <IconDots class="h-5 w-5" />
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                            <DropdownMenu.Content side="bottom" align="end" sideOffset={4} class="stor-menu z-[var(--stor-layer-menu)] w-48 py-1">
                                <DropdownMenu.Item class="flex cursor-default items-center gap-2 px-3 py-2 text-sm text-[var(--stor-ink)] outline-none data-[highlighted]:bg-[var(--stor-surface-muted)] sm:hidden" onSelect={openAddModal}>
                                    <IconPlus class="h-4 w-4" /> Add photos
                                </DropdownMenu.Item>
                                {#if photoCount > 0}
                                    <DropdownMenu.Item class="flex cursor-default items-center gap-2 px-3 py-2 text-sm text-[var(--stor-ink)] outline-none data-[highlighted]:bg-[var(--stor-surface-muted)] md:hidden" onSelect={() => onPublish(album!)}>
                                        <IconShare class="h-4 w-4" /> Publish album
                                    </DropdownMenu.Item>
                                    <DropdownMenu.Item class="flex cursor-default items-center gap-2 px-3 py-2 text-sm text-[var(--stor-ink)] outline-none data-[highlighted]:bg-[var(--stor-surface-muted)]" onSelect={() => { selectMode = !selectMode; selectedMembers = new Set(); dockConfirm = null; }}>
                                        <IconCheckboxMultiple class="h-4 w-4" /> {selectMode ? 'Done selecting' : 'Select photos'}
                                    </DropdownMenu.Item>
                                {/if}
                                <DropdownMenu.Item class="flex cursor-default items-center gap-2 px-3 py-2 text-sm text-[var(--stor-ink)] outline-none data-[highlighted]:bg-[var(--stor-surface-muted)]" onSelect={beginEdit}>
                                    <IconPencil class="h-4 w-4" /> Edit album
                                </DropdownMenu.Item>
                                <DropdownMenu.Separator class="my-1 h-px bg-[var(--stor-border)]" />
                                <DropdownMenu.Item class="flex cursor-default items-center gap-2 px-3 py-2 text-sm text-[var(--stor-negative)] outline-none data-[highlighted]:bg-[var(--stor-negative-soft)]" onSelect={() => (deleteOpen = true)}>
                                    <IconTrash class="h-4 w-4" /> Remove album
                                </DropdownMenu.Item>
                            </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                </div>
            </CommandOnly>
        </div>

        {#if !source}
            <div class="p-6 text-sm text-[var(--stor-muted-text)]" role="status">Loading album…</div>
        {:else if photoCount === 0}
            <div class="flex flex-1 items-center justify-center p-6">
                <EmptyState icon={IconImage} title="Album is empty" description="Choose photos from your private gallery to add them here.">
                    <CommandOnly>
                        <Button onclick={openAddModal}><IconPlus class="h-4 w-4" /> Add photos</Button>
                    </CommandOnly>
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
                    {tenantId}
                    {logId}
                    {revision}
                    {density}
                    opening="start"
                    chips={false}
                    showLatest={false}
                    selecting={selectMode}
                    selectedIds={selectedMembers}
                    onOpen={(id) => selectMode ? toggleMember(id) : onOpenPhoto(id, source!.filter)}
                    onSelect={(id) => { selectMode = true; toggleMember(id); }}
                    onSelectMonth={(month, select) => void selectMonth(month, select)}
                />
                {#if selectMode}
                    <SelectionDock
                        count={selectedMembers.size}
                        label={`${selectedMembers.size} ${selectedMembers.size === 1 ? 'photo' : 'photos'} selected`}
                        confirm={dockConfirm}
                        onCancelConfirm={() => (dockConfirm = null)}
                        onClear={clearSelection}
                    >
                        {#snippet actions()}
                            <CommandOnly>
                                <button
                                    type="button"
                                    class="stor-dock-action stor-dock-action-danger"
                                    disabled={selectedMembers.size === 0 || busy}
                                    onclick={requestRemoveSelected}
                                >
                                    Remove from album
                                </button>
                            </CommandOnly>
                        {/snippet}
                    </SelectionDock>
                {/if}
            </div>
        {/if}
    {:else}
        <div class="p-6 text-sm text-[var(--stor-muted-text)]" role="status">Loading album…</div>
    {/if}
{:else if albums.length === 0}
    <div class="flex flex-1 items-center justify-center p-6">
        <EmptyState icon={IconImage} title="No albums yet" description="Collect photos without making another copy of each file.">
            <CommandOnly><Button data-dialog-origin={openCreate || undefined} onclick={onCreate}><IconPlus class="h-4 w-4" /> New album</Button></CommandOnly>
        </EmptyState>
    </div>
{:else}
    <div class="min-h-0 flex-1 overflow-y-auto p-3 pb-24 sm:p-5 sm:pb-8">
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
            {#each albums as item (item.id)}
                <AlbumCard album={item} {tenantId} {logId} onOpen={() => onOpenAlbum(item.id)} />
            {/each}
        </div>
    </div>
{/if}

<CommandModal show={openCreate || editOpen} title={editOpen ? 'Edit album' : 'New album'} onClose={() => { editOpen = false; onCloseCreate(); }}>
    <form onsubmit={(event) => { event.preventDefault(); void saveAlbum(editOpen); }} class="space-y-4">
        <Field label="Name" htmlFor="album-title" required>
            <Input id="album-title" bind:value={title} maxlength={120} required />
        </Field>
        <Field label="Description" htmlFor="album-description">
            <Input id="album-description" bind:value={description} maxlength={240} placeholder="Optional short note" />
        </Field>
        {#if error}<p role="alert" class="text-sm text-[var(--stor-negative)]">{error}</p>{/if}
        <div class="flex justify-end gap-2"><Button variant="secondary" onclick={() => { editOpen = false; onCloseCreate(); }}>Cancel</Button><Button type="submit" disabled={busy}>{busy ? 'Saving…' : editOpen ? 'Save album' : 'Create album'}</Button></div>
    </form>
</CommandModal>

<CommandModal show={addOpen} title="Add photos to album" onClose={() => { addOpen = false; selectedCandidates = new Set(); }}>
    <div class="space-y-3">
        <SearchField compact bind:value={chooseQuery} placeholder="Search captions or filenames…" ariaLabel="Search photos to add" />
        <div class="max-h-[58vh] overflow-y-auto pr-0.5">
            {#if candidates.length > 0}
                <div class="gallery-picker-grid">
                    {#each candidates as candidate (candidate.id)}
                        {@const existing = Boolean(candidate.in_album)}
                        {@const checked = existing || selectedCandidates.has(candidate.id)}
                        <button
                            type="button"
                            class="gallery-picker-card"
                            disabled={existing}
                            aria-pressed={checked}
                            aria-label={`${existing ? 'Already in album: ' : checked ? 'Deselect ' : 'Select '}${candidate.caption || candidate.filename}`}
                            data-selected={!existing && checked ? '' : undefined}
                            data-existing={existing ? '' : undefined}
                            onclick={() => toggleCandidate(candidate.id)}
                        >
                            <PhotoThumb photo={candidate} {tenantId} {logId} />
                            {#if existing}
                                <span class="absolute right-1.5 top-1.5 rounded-full bg-black/65 px-2 py-0.5 text-[10.5px] font-semibold text-white">In album</span>
                            {:else}
                                <span
                                    class="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full transition-colors {checked ? 'bg-[var(--stor-accent)] text-[var(--stor-action-text)]' : 'bg-black/35 text-transparent shadow-[inset_0_0_0_1.5px_rgba(255,255,255,0.9)]'}"
                                    aria-hidden="true"
                                >
                                    <IconCheck class="h-3.5 w-3.5" />
                                </span>
                            {/if}
                            <span class="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/65 to-transparent px-2 pb-1.5 pt-4 text-[11px] font-medium text-white">
                                {candidate.caption || candidate.filename}
                            </span>
                        </button>
                    {/each}
                </div>
            {:else}
                <p class="py-8 text-center text-sm text-[var(--stor-muted-text)]">No photos found.</p>
            {/if}
            {#if candidatesMore}
                <div class="py-3 text-center">
                    <Button variant="secondary" size="sm" disabled={loadingCandidates} onclick={() => void loadMoreCandidates()}>
                        {loadingCandidates ? 'Loading…' : 'Load more photos'}
                    </Button>
                </div>
            {/if}
        </div>
        <div class="flex items-center justify-between gap-3 pt-1">
            <span class="text-xs font-medium tabular-nums text-[var(--stor-muted-text)]">
                {selectedCandidates.size > 0 ? `${selectedCandidates.size} selected` : 'Tap photos to select'}
            </span>
            <Button disabled={busy || selectedCandidates.size === 0} onclick={() => void addSelected()}>
                Add {selectedCandidates.size || ''} {selectedCandidates.size === 1 ? 'photo' : 'photos'}
            </Button>
        </div>
    </div>
</CommandModal>

<CommandConfirmDialog show={deleteOpen} title="Remove album?" message="Photos stay in your gallery. This album can be recovered from log history." confirmLabel="Remove album" onConfirm={() => void removeAlbum()} onCancel={() => deleteOpen = false} />
