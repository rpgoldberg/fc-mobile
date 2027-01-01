import { useState, useCallback, useEffect, useMemo, useRef } from 'preact/hooks';
import { useQuery } from '@tanstack/react-query';
import type { Figure } from '@figurecollecting/fc-shared';
import { SlimHeader } from '../components/layout/SlimHeader';
import { PullToRefresh } from '../components/ui/PullToRefresh';
import { ErrorState } from '../components/ui/ErrorState';
import { LastSyncedBadge } from '../components/ui/LastSyncedBadge';
import { CabinetScene } from '../components/display/CabinetScene';
import { CaseTabs, type CaseCard } from '../components/display/CaseTabs';
import { FloatingNav } from '../components/display/FloatingNav';
import { HeaderAdd } from '../components/layout/HeaderAdd';
import { CaseViewCard } from '../components/display/CaseViewCard';
import { notShelvedLine, splitForShelves } from '../components/display/shelved';
import { countEstimated } from '../components/display/sizeBasis';
import { useCasePrefs } from '../components/display/useCasePrefs';
import { JustifiedRows } from '../components/display/JustifiedRows';
import { BrandWatermark } from '../components/brand/BrandWatermark';
import { DisplayToggle } from '../components/display/DisplayToggle';
import { HeightPanel } from '../curation/HeightPanel';
import { useHeightRight } from '../curation/right';
import { imageRefFromProductImage } from '../components/display/figureArt';
import { FigureViewer } from '../components/display/FigureViewer';
import { DetailPane } from '../components/display/DetailPane';
import { AppliedChips } from '../components/collection/AppliedChips';
import { CatalogueLoadStrip } from '../components/sync/CatalogueLoadStrip';
import { PictureLoadBolt } from '../components/sync/PictureLoadBolt';
import { setWallWaiting } from '../media/imageLoading';
import { TabbedFilterSheet } from '../components/collection/TabbedFilterSheet';
import { useCollection, useCollectionCounts } from '../hooks/useCollection';
import { useLastSynced } from '../local/useLocal';
import { localSession } from '../local/session';
import type { LocalFigure } from '../local/figures';
import { FormerList } from '../components/collection/FormerList';
import { COLLECTION_TABS, useFigureListParams, type CollectionTab, type ListFilters } from '../hooks/useFigureListParams';
import { useReachShown } from '../hooks/useReachShown';
import { imagesComplete, setFetchOrder, useCollectionImages } from '../hooks/useCollectionImages';
import { useElementWidth } from '../hooks/useElementWidth';
import { useAuthPhase } from '../local/useLocal';
import { usePricesShown } from '../hooks/usePriceClock';
import { applyFilters, holdingOf } from '../utils/facets';
import { sortFigures } from '../utils/sortFigures';
import { getFixtureFigures, getFixtureImageRef, getFixtureSteady, isFixtureMode } from '../dev-fixtures/fixtures';
import { Style } from '../styles/Style';
import { BackToClose } from '../hooks/useBackToClose';
import { GO_TO_FORMER, GO_TO_NOT_SHELVED, GO_TO_NO_FIT, takeGoToRequest } from '../components/display/goToRequest';
import { showToast } from '../stores/toast';

/** Fold-open near-square threshold: at or above this container width, the
 *  figure detail opens as a right-hand pane instead of a full-screen
 *  takeover. A container query (measured width), never a device/UA check. */
const DUAL_PANE_MIN_WIDTH = 640;

/** Shelf-shaped loading skeleton. */
function SkeletonShelves() {
  return (
    <div class="skeleton-shelves" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div key={i} class="skeleton-shelves__bay">
          <div class="skeleton-shelves__figure" style={{ width: '26%' }} />
          <div class="skeleton-shelves__figure" style={{ width: '34%' }} />
          <div class="skeleton-shelves__figure" style={{ width: '22%' }} />
        </div>
      ))}
      <Style css={`
        .skeleton-shelves {
          display: flex;
          flex-direction: column;
          gap: var(--space-gap);
          padding: var(--space-2) var(--space-page);
        }
        .skeleton-shelves__bay {
          display: flex;
          align-items: flex-end;
          justify-content: space-evenly;
          height: var(--shelf-h, 168px);
          background: var(--surface-secondary);
          border-radius: var(--radius-md);
          padding: var(--space-2);
        }
        .skeleton-shelves__figure {
          height: 78%;
          border-radius: var(--radius-sm);
          background: var(--surface-tertiary);
          animation: skeleton-shelves-pulse 1.5s ease-in-out infinite;
        }
        @keyframes skeleton-shelves-pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.55; }
        }
      `} />
    </div>
  );
}

const EMPTY_TAB: Record<string, string> = {
  owned: 'Your collection is empty. Add figures to get started!',
  ordered: 'Nothing ordered yet.',
  wished: 'Nothing wished for yet.',
  former: 'Nothing here: every copy is still yours.',
};

/** The fixtures hold no default: every holding shows until Refine picks some. */
const NO_HOLDINGS: readonly CollectionTab[] = [];
const NO_FILTERS: ListFilters = { status: [], mfr: [], dist: [], scale: [], origin: [], cat: [], type: [], tag: [], price: [] };
const NONE: ReadonlySet<string> = new Set();

/** Each holding's count over a figure list (the fixtures, which the local store does not count). */
function countHoldings(figures: Figure[]): Record<CollectionTab, number> {
  const counts = Object.fromEntries(COLLECTION_TABS.map((h) => [h, 0])) as Record<CollectionTab, number>;
  for (const f of figures) {
    const h = holdingOf(f) as CollectionTab;
    if (h in counts) counts[h] += 1;
  }
  return counts;
}

export function Collection() {
  const phase = useAuthPhase();
  // Fixture mode (dev default): the app runs fully offline against the
  // gitignored matted fixtures — still through the query layer. `?fx=N`
  // multiplies the set to stress-test virtualization at real scale.
  const fixtureMode = useMemo(() => isFixtureMode(), []);
  const {
    layout,
    density,
    filters,
    sort,
    order,
    labels,
    defaults,
    setLayout,
    setDensity,
    setFilters,
    setSort,
    setLabels,
  } = useFigureListParams({ labelsDefault: !fixtureMode, holdingsDefault: fixtureMode ? NO_HOLDINGS : undefined });
  const [filterOpen, setFilterOpen] = useState(false);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  // the figure last opened, by id: the Info tab opens it again wherever a re-sort or filter has moved it
  const [lastOpenedId, setLastOpenedId] = useState<string | null>(null);
  const [caseCard, setCaseCard] = useState<CaseCard | null>(null);
  const [casePrefs, setCasePrefs] = useCasePrefs();
  // MISFIT-CHIP-1: the case's do-not-fit list (open or not) and how many figures are in it, for the View card's entry
  const [misfitsOpen, setMisfitsOpen] = useState(false);
  const [misfitCount, setMisfitCount] = useState(0);
  // NAV-1218-W: the furthest back the case allows on this screen now, for the View card's "here"
  const [furthestHere, setFurthestHere] = useState<number | undefined>(undefined);
  // the list belongs to the case: leaving it for the tiles closes it
  useEffect(() => {
    if (layout !== 'case') setMisfitsOpen(false);
  }, [layout]);
  const pageRef = useRef<HTMLDivElement>(null);
  const pageWidth = useElementWidth(pageRef, 360);
  // NAV-FLOAT: the column the case is drawn in; its floating controls keep inside it (beside the Info pane, not over it)
  const caseColRef = useRef<HTMLDivElement>(null);
  const dualPane = pageWidth >= DUAL_PANE_MIN_WIDTH;

  const fixtureFigures = useMemo(() => getFixtureFigures(), []);
  const fixturesQuery = useQuery<Figure[]>({
    queryKey: ['dev-fixtures', fixtureFigures.length],
    queryFn: () => Promise.resolve(fixtureFigures),
    enabled: fixtureMode,
    staleTime: Infinity,
  });

  // The local store (WK-15): every holding, every item, no page cap and no request; Refine's holdings choose among them.
  const collectionQuery = useCollection({ sortBy: sort, sortOrder: order, status: 'all' });
  const counts = useCollectionCounts();
  const lastSynced = useLastSynced();
  // OFFLINE-O7: with the offline strip, one answer for both
  const reach = useReachShown();
  const outOfReach = reach === 'offline' || reach === 'unreachable';

  // ADDR-1: a figure owned, ordered or wished stands in the case as its kept image (online or off); one
  // without, as its plate.
  const collectionImages = useCollectionImages();
  const localFigures = collectionQuery.data?.data;
  const withImages = useMemo(
    () =>
      (localFigures ?? []).map((f) => {
        // Kept by product: the same product on another tab shows the same image.
        const image = collectionImages.get(f.local.headId);
        return image === undefined ? f : { ...f, imageUrl: image.url };
      }),
    [localFigures, collectionImages],
  );
  // IMG-SHOW-1: the case draws a figure from its kept image, mask and grounding, as fixtures are drawn
  const keptImageFor = useCallback(
    (f: Figure) => {
      const kept = collectionImages.get((f as LocalFigure).local.headId);
      return kept && imageRefFromProductImage({ ...kept, ...(kept.maskUrl === undefined ? {} : { mask: { url: kept.maskUrl } }) });
    },
    [collectionImages],
  );
  // FETCH-FIRST: the image sync fetches the pictures of what the case draws first, then the rest as the case stands them
  const fetchInCaseOrder = useCallback((shown: readonly Figure[]) => setFetchOrder(shown.map((f) => (f as LocalFigure).local.headId)), []);
  // HL-APP: a price past its fresh_until is off the figure here, ahead of the sort, the filter and every card
  const figures = usePricesShown<Figure>(fixtureMode ? (fixturesQuery.data ?? []) : withImages);
  const isLoading = fixtureMode ? fixturesQuery.isLoading : phase === 'loading' || collectionQuery.isLoading;
  const isError = fixtureMode ? fixturesQuery.isError : collectionQuery.isError;
  const holdingCounts = useMemo(
    () => (fixtureMode ? countHoldings(figures) : (counts ?? countHoldings([]))),
    [fixtureMode, figures, counts],
  );

  // The chosen holdings' figures (the total), then the facet filters and the sort, client-side over the
  // loaded set (fixture parity; keeps working against cached data when offline).
  const scoped = useMemo(() => applyFilters(figures, { ...NO_FILTERS, status: filters.status }), [figures, filters.status]);
  const total = scoped.length;
  const visible = useMemo(
    () => sortFigures(applyFilters(scoped, filters), sort, order),
    [scoped, filters, sort, order],
  );
  // PHOTOS1: the cards tell no order of their own: the image sync fetches in the order they list the figures, top first
  useEffect(() => {
    if (!fixtureMode && layout !== 'case') setFetchOrder(visible.map((f) => (f as LocalFigure).local.headId));
  }, [fixtureMode, layout, visible]);
  // FIGURES-ONLY-1: the case stands figures only; goods and media stay in `visible` (the tiles, Info) and are counted for the View card
  const onShelves = useMemo(() => splitForShelves(visible), [visible]);
  // SIZE-BASIS-1: how many of the figures the case stands are sized from an estimate (the View card says so)
  const estimatedCount = useMemo(() => countEstimated(onShelves.shelved), [onShelves]);
  // PINCH-1: a new filter or sort starts the case's picture at 1x; new data under the same one (an image kept) does not
  const filterKey = useMemo(() => JSON.stringify([filters, sort, order]), [filters, sort, order]);
  const onlyHolding = filters.status.length === 1 ? (filters.status[0] as CollectionTab) : null;
  const lastOpened = lastOpenedId === null ? -1 : visible.findIndex((f) => f._id === lastOpenedId);

  const handleRefresh = useCallback(async () => {
    if (fixtureMode) await fixturesQuery.refetch();
    else await localSession.peek()?.engine.refreshCards();
  }, [fixtureMode, fixturesQuery]);

  const handleSelect = useCallback((figure: Figure, index: number) => {
    setViewerIndex(index);
    setLastOpenedId(figure._id);
  }, []);

  // CARD-VIEW-1 part 3 (Ross 10-25): a card's Go to. Whether the card covers the shelving is the state that already chooses
  // the card: beside the case (the pane, showDetailPane) it stays open; over it (the full-screen viewer, every layout where
  // the pane is not beside it) it closes first. Then the case stands at the figure's shelf framing (CabinetScene's goTo;
  // NAV-SCOPE: the case's one view, no view switched to or stored).
  const showDetailPane = dualPane && viewerIndex !== null && !!visible[viewerIndex];
  const [goTo, setGoTo] = useState<{ figureId: string; seq: number } | null>(null);
  const goToSeq = useRef(0);
  const goToCase = (figure: Figure) => {
    if (!showDetailPane) setViewerIndex(null);
    if (layout !== 'case') setLayout('case');
    setGoTo({ figureId: figure._id, seq: ++goToSeq.current });
  };
  // the figures the case stood on no shelf as it last laid them out (kept while the tiles show), and the ones it never shelves
  const [unplaced, setUnplaced] = useState<ReadonlySet<string>>(NONE);
  const shelvedIds = useMemo(() => new Set(onShelves.shelved.map((f) => f._id)), [onShelves]);
  const goToBlocked = (figure: Figure): string | null => {
    if (holdingOf(figure) === 'former') return GO_TO_FORMER;
    if (!shelvedIds.has(figure._id)) return GO_TO_NOT_SHELVED;
    return unplaced.has(figure._id) ? GO_TO_NO_FIT : null;
  };
  // Go to from the figure page (search, Copies and actions): taken up once, here, when the collection is loaded. A holding
  // Refine leaves out is added so the figure shows; one hidden by its other filters is said so
  const pendingGoTo = useRef<string | null | undefined>(undefined);
  if (pendingGoTo.current === undefined) pendingGoTo.current = takeGoToRequest();
  useEffect(() => {
    const id = pendingGoTo.current;
    if (!id || isLoading) return;
    const shown = visible.find((f) => f._id === id);
    if (shown) {
      pendingGoTo.current = null;
      goToCase(shown);
      return;
    }
    const anywhere = figures.find((f) => f._id === id);
    const holding = anywhere === undefined ? null : (holdingOf(anywhere) as CollectionTab);
    if (holding !== null && holding !== 'former' && filters.status.length > 0 && !filters.status.includes(holding)) {
      setFilters({ ...filters, status: [...filters.status, holding] });
      return;
    }
    pendingGoTo.current = null;
    showToast(anywhere === undefined ? 'That figure is not in your collection' : holding === 'former' ? GO_TO_FORMER : 'Refine hides that figure: clear its filters to go to it');
    // goToCase reads this render's state; the request is taken up once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, visible, figures, filters]);

  // the height ruler, for a person who may correct heights, in the case: on, a tap on a figure opens the height panel instead
  // of the viewer. The panel holds its figure by id, and goes with the ruler, the case or the account it was opened for; not with
  // the connection, as it has to say what became of a save
  const heightRight = useHeightRight();
  const [rulerOn, setRulerOn] = useState(false);
  const [measured, setMeasured] = useState<{ headId: string; account: string; side: 'start' | 'end' } | null>(null);
  useEffect(() => {
    if (layout === 'case' && heightRight.account !== undefined) return;
    setRulerOn(false);
    setMeasured(null);
  }, [layout, heightRight.account]);
  const measuredShown = layout === 'case' && measured !== null && measured.account === heightRight.account ? measured : null;
  const measuredFigure = measuredShown && withImages.find((f) => f.local.heads.includes(measuredShown.headId));
  const ruler = {
    on: rulerOn,
    onToggle: () => {
      setRulerOn(!rulerOn);
      setMeasured(null);
    },
  };
  const tapInCase = (figure: Figure) => {
    if (!rulerOn || !heightRight.ruler) return handleSelect(figure, visible.indexOf(figure));
    // on the other side of the case than the figure, where there is room for both, so the change is seen
    const middle = (el: Element | null | undefined) => {
      const r = el?.getBoundingClientRect();
      return r === undefined ? 0 : r.left + r.width / 2;
    };
    const col = caseColRef.current;
    const side = middle(col?.querySelector(`button[data-figure-id="${CSS.escape(figure._id)}"]`)) < middle(col) ? 'end' : 'start';
    setMeasured({ headId: figure._id, account: heightRight.account!, side });
  };

  const rulerShown = heightRight.ruler && layout === 'case' && !fixtureMode;
  // beside the ruler a narrow screen has no room for the whole title: the count then goes as a whole, never cut to another number
  const title = rulerShown ? (
    <span class="page-collection__title">
      <span>Collection</span> <span>({total})</span>
    </span>
  ) : (
    <span>Collection ({total})</span>
  );

  // No Select until a selection can do something (BULK-1: move to a cabinet or shelf, change status, mark arrived).
  const headerActions = (
    <>
      <DisplayToggle
        ruler={rulerShown ? ruler : undefined}
        layout={layout}
        density={density}
        labels={labels}
        onLayout={setLayout}
        onDensity={setDensity}
        onLabels={setLabels}
      />
      {/* ADDFAB b: Add sits here on the collection, so the pull-up tabs have the strip's whole width */}
      <HeaderAdd />
    </>
  );

  // Signed out (and not running on fixtures)
  if (phase === 'signed-out' && !fixtureMode) {
    return (
      <div class="page-collection" data-density={density} ref={pageRef}>
        <SlimHeader context={<span>Collection</span>} />
        {/* The sign-in-to-sync banner above carries the one Sign in button. */}
        <p class="page-collection__empty">Sign in to see your collection</p>
        <Style css={styles} />
      </div>
    );
  }

  // Loading
  if (isLoading) {
    return (
      <div class="page-collection" data-density={density} ref={pageRef}>
        <SlimHeader context={<span>Collection</span>} sign={<PictureLoadBolt />} actions={headerActions} />
        <SkeletonShelves />
        <Style css={styles} />
      </div>
    );
  }

  // Error with nothing to show
  if (isError && figures.length === 0) {
    return (
      <div class="page-collection" data-density={density} ref={pageRef}>
        <SlimHeader context={<span>Collection</span>} />
        <ErrorState
          title="Couldn't load your collection"
          message="This device's copy of your collection could not be read. Try again?"
          onRetry={handleRefresh}
        />
        <Style css={styles} />
      </div>
    );
  }

  const shownLayout = layout;
  // A device that holds nothing cannot tell an empty collection from one it has yet to fetch.
  const signInFirst = !fixtureMode && figures.length === 0 && localSession.value?.status.value === 'reauth-required';
  const emptyText = signInFirst ? 'Sign in to see your collection.' : fixtureMode ? EMPTY_TAB['owned'] : onlyHolding !== null ? EMPTY_TAB[onlyHolding] : 'Nothing here yet.';

  return (
    <div class={`page-collection cq-grid ${shownLayout === 'case' ? 'page-collection--case' : ''}`} data-density={density} ref={pageRef}>
      <SlimHeader context={title} sign={<PictureLoadBolt />} actions={headerActions} />
      {!fixtureMode && outOfReach && <LastSyncedBadge timestamp={lastSynced} />}
      {/* LOADBAR-2: while the catalogue loads, a strip over the filter row says so */}
      <CatalogueLoadStrip>
        <AppliedChips filters={filters} defaults={defaults} shown={visible.length} total={total} onChange={setFilters} />
      </CatalogueLoadStrip>

      <div class={`page-collection__body ${showDetailPane ? 'page-collection__body--split' : ''}`}>
        <div class="page-collection__grid-col" ref={caseColRef}>
          {measuredShown && (
            <div class="page-collection__measuring" data-side={measuredShown.side}>
              <HeightPanel
                key={measuredShown.headId}
                account={measuredShown.account}
                headId={measuredShown.headId}
                figures={withImages}
                noFit={measuredFigure != null && unplaced.has(measuredFigure._id)}
                onClose={() => setMeasured(null)}
              />
            </div>
          )}
          <PullToRefresh onRefresh={handleRefresh}>
            {scoped.length === 0 ? (
              <p class="page-collection__empty">{emptyText}</p>
            ) : visible.length === 0 ? (
              <p class="page-collection__empty">No figures match your filters.</p>
            ) : !fixtureMode && onlyHolding === 'former' ? (
              <FormerList figures={visible as LocalFigure[]} onOpen={(f) => setViewerIndex(visible.indexOf(f))} />
            ) : shownLayout === 'case' ? (
              <div class="page-collection__display page-collection__display--case">
                <CabinetScene
                  figures={onShelves.shelved}
                  onSelect={tapInCase}
                  prefs={casePrefs}
                  labels={labels}
                  imageFor={fixtureMode ? getFixtureImageRef : keptImageFor}
                  filterKey={filterKey}
                  // LAYOUT-STABLE-1: the real collection's pictures stream in for minutes; the fixtures' never do (?fxsteady=1 for e2e)
                  steadyLayout={!fixtureMode || getFixtureSteady()}
                  imagesComplete={fixtureMode || imagesComplete(collectionImages)}
                  misfitsOpen={misfitsOpen}
                  onMisfitsOpen={setMisfitsOpen}
                  onMisfitCount={setMisfitCount}
                  onFurthest={setFurthestHere}
                  onPrefs={setCasePrefs}
                  goTo={goTo}
                  onWentTo={(_id, found) => {
                    setGoTo(null);
                    if (!found) showToast(GO_TO_NO_FIT);
                  }}
                  onUnplaced={setUnplaced}
                  onViewOrder={fixtureMode ? undefined : fetchInCaseOrder}
                  onWallWaiting={setWallWaiting}
                />
              </div>
            ) : (
              <div class="page-collection__display page-collection__display--flush">
                <JustifiedRows
                  figures={visible}
                  density={density}
                  onSelect={handleSelect}
                  labels={labels}
                  watermark={<BrandWatermark />}
                />
              </div>
            )}
          </PullToRefresh>
        </div>

        {showDetailPane && (
          <DetailPane
            figure={visible[viewerIndex]}
            index={viewerIndex}
            total={visible.length}
            onClose={() => setViewerIndex(null)}
            goTo={goToCase}
            goToBlocked={goToBlocked}
          />
        )}
      </div>

      {/* both layouts: Refine's way in now the filter row comes and goes; the View card is the case's */}
      <CaseTabs
        order={casePrefs.tabOrder}
        viewEnabled={shownLayout === 'case'}
        infoEnabled={lastOpened >= 0}
        open={caseCard ?? (filterOpen ? 'refine' : null)}
        onTab={(tab) => {
          if (tab === 'view') setCaseCard('view');
          else if (tab === 'refine') setFilterOpen(true);
          else if (lastOpened >= 0) setViewerIndex(lastOpened);
        }}
      />

      {/* NAV-FLOAT: the Free camera's left Z and right XY hat, floating over the case while it offers its jog; away
          while the View card or the do-not-fit list lies over the case (NAV-SCOPE: the header has no menu over the case) */}
      <FloatingNav within={caseColRef} hidden={caseCard === 'view' || misfitsOpen} />

      <CaseViewCard
        open={caseCard === 'view'}
        prefs={casePrefs}
        onChange={setCasePrefs}
        onClose={() => setCaseCard(null)}
        misfitCount={misfitCount}
        onShowMisfits={() => {
          setCaseCard(null);
          setMisfitsOpen(true);
        }}
        notShelved={notShelvedLine(onShelves.goods, onShelves.media)}
        estimatedCount={estimatedCount}
        furthestHereMm={shownLayout === 'case' ? furthestHere : undefined}
      />
      {/* Back and Esc close the card on top, never the Info pane under it */}
      {caseCard === 'view' && <BackToClose onClose={() => setCaseCard(null)} />}
      {misfitsOpen && shownLayout === 'case' && <BackToClose onClose={() => setMisfitsOpen(false)} />}
      {filterOpen && <BackToClose onClose={() => setFilterOpen(false)} />}

      <TabbedFilterSheet
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        figures={scoped}
        filters={filters}
        defaults={defaults}
        holdings={holdingCounts}
        shown={visible.length}
        total={total}
        sort={sort}
        order={order}
        onApply={setFilters}
        onSort={setSort}
      />

      {!dualPane && viewerIndex !== null && (
        <FigureViewer
          figures={visible}
          index={viewerIndex}
          onClose={() => setViewerIndex(null)}
          goTo={goToCase}
          goToBlocked={goToBlocked}
        />
      )}

      <Style css={styles} />
    </div>
  );
}

const styles = `
  .page-collection__empty {
    text-align: center;
    color: var(--text-secondary);
    padding: var(--space-8) var(--space-page);
    font-size: var(--font-sm);
  }

  .page-collection__display {
    padding: 0 var(--space-1) var(--space-4);
  }

  /* justified rows go edge-to-edge */
  .page-collection__display--flush {
    padding: 0 0 var(--space-4);
  }

  /* the cabinets fill the frame left above the tabs; the room, not padding, takes any spare space */
  .page-collection__display--case {
    padding: 0;
    height: 100%;
  }

  /* The case ends above the pull-up tabs (B1), in CSS so it follows any change above it (the offline
     banner, the chips row) and a turn of the phone: the page is the content area, which ends at the tab
     bar, less the pull-up tabs (32 px) and a 4 px gap; a column whose header, filter bar and chips take
     what they need and whose body, down to the scene, the rest. The camera re-frames on the scene's own
     resize (CabinetScene's useFrame). */
  .animated-route:has(> .page-collection--case) {
    height: 100%;
  }

  .page-collection--case {
    display: flex;
    flex-direction: column;
    height: 100%;
    box-sizing: border-box;
    padding-bottom: 36px;
  }

  .page-collection--case > * {
    flex-shrink: 0;
  }

  .page-collection--case > .page-collection__body {
    flex: 1 1 0;
    min-height: 0;
  }

  .page-collection__display--case > .cabinet-scene {
    height: 100%;
  }

  /* Fold dual-pane (>= 640px container width): grid condenses left, detail
     opens as a right-hand pane instead of a full-screen viewer takeover. */
  .page-collection__body {
    display: flex;
    align-items: stretch;
  }

  .page-collection__grid-col {
    flex: 1;
    min-width: 0;
  }

  /* one line high: a count that does not fit beside the word wraps out of sight */
  .page-collection__title {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.3em;
    min-width: 0;
    height: 1.25em;
    line-height: 1.25;
    overflow: hidden;
  }

  .page-collection__title > :first-child {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* the height panel lies over the top of the case and takes no room of it */
  .page-collection__measuring {
    position: relative;
    z-index: 15;
    height: 0;
  }

  .page-collection__measuring[data-side='end'] > .height-panel {
    left: auto;
    right: var(--space-2);
  }

  .page-collection__body--split .page-collection__grid-col {
    border-right: 1px solid var(--border-subtle);
  }

  /* the tiles end above the pull-up tabs (32 px and a 4 px gap), like the case */
  .page-collection.cq-grid:not(.page-collection--case) {
    padding-bottom: 36px;
  }
`;
