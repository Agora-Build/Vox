import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Pagination, PaginationContent, PaginationItem, PaginationLink, PaginationNext, PaginationPrevious, PaginationEllipsis } from "@/components/ui/pagination";
import { ClipboardList, CheckCircle, XCircle, Loader2, Clock, CalendarClock, CalendarPlus, MousePointerClick, MoreHorizontal, Pause, Play, Pencil, Trash2, Zap, AlertTriangle, Phone, Ban, Info } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { useLocation, useSearch, Link } from "wouter";
import { formatSmartTimestamp, formatSite, formatRegion } from "@/lib/utils";
import { useRegionLocations, useRegionLocationOptions } from "@/hooks/use-regions";
import {
  DEFAULT_JOB_FILTERS, DEFAULT_SCHEDULE_FILTERS, JOB_STATUSES, JOB_TIME_RANGES, JOBS_PAGE_SIZE, SCHEDULE_STATUSES,
  evalJobsHref, jobDetailHref, jobListRequestUrl, readEvalJobsView,
  type EvalJobsView, type JobListView, type ScheduleFilters,
} from "@/lib/job-list-view";
import { format } from "date-fns";
import type { EvalJob, EvalSchedule, EvalFlow as EvalFlowType } from "@shared/schema";

// canManage is the server's owner-only decision for run-now/resume (matches the
// backend), so the UI never offers actions that would 403.
type ScheduleStatus = "active" | "paused" | "inactive";
type EnrichedSchedule = EvalSchedule & {
  evalFlowName: string;
  creatorName: string;
  canManage?: boolean;
  canExtend?: boolean;
  status?: ScheduleStatus;
  expiringSoon?: boolean;
  dispatchBlocked?: { reason: string; detail: string } | null;
};

interface AuthStatus {
  user: { id: number; isAdmin: boolean } | null;
}

type EnrichedEvalJob = EvalJob & { creatorName?: string | null; type?: "manual" | "scheduled"; responseRate?: number | null };

function FilterSelect({ label, value, options, onChange, testId, fallbackLabel, wide }: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  testId: string;
  fallbackLabel?: string;
  wide?: boolean;
}) {
  const missingOption = !options.some((option) => option.value === value);
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className={wide ? "w-[200px] max-w-full" : "w-[160px] max-w-full"} data-testid={testId}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
        {missingOption && <SelectItem value={value}>{fallbackLabel ?? value}</SelectItem>}
      </SelectContent>
    </Select>
  );
}

const STATUS_CONFIG: Record<string, { variant: "default" | "destructive" | "secondary" | "outline"; icon: React.ElementType }> = {
  completed: { variant: "default", icon: CheckCircle },
  failed: { variant: "destructive", icon: XCircle },
  running: { variant: "secondary", icon: Loader2 },
  pending: { variant: "outline", icon: Clock },
  // A job cancelled while pending (stored as failed, cancelled_at set).
  cancelled: { variant: "secondary", icon: Ban },
};

function ScheduledJobsBlock({ filters, onFiltersChange }: {
  filters: ScheduleFilters;
  onFiltersChange: (filters: ScheduleFilters) => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: auth } = useQuery<AuthStatus>({ queryKey: ["/api/auth/status"] });
  const userId = auth?.user?.id;
  const isAdmin = auth?.user?.isAdmin ?? false;

  const { data: schedules, isLoading, isLoadingError } = useQuery<EnrichedSchedule[]>({
    queryKey: ["/api/eval-schedules"],
    refetchInterval: 30000,
  });
  const { data: regionLocations } = useRegionLocations();
  const scheduleFlows = new Map((schedules ?? []).map((s) => [String(s.evalFlowId), s.evalFlowName]));
  const flowOptions = Array.from(scheduleFlows, ([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const regionOptions = Array.from(new Set((schedules ?? []).map((s) => s.region)), (value) => ({
    value,
    label: formatRegion(value, regionLocations),
  })).sort((a, b) => a.label.localeCompare(b.label));
  const hasActiveFilters = filters.evalFlowId !== "all" || filters.region !== "all" || filters.status !== "all";
  const shownSchedules = (schedules ?? [])
    .map((s) => ({ ...s, status: s.status ?? (s.isEnabled ? "active" : "paused") }))
    .filter((s) =>
      (filters.evalFlowId === "all" || String(s.evalFlowId) === filters.evalFlowId) &&
      (filters.region === "all" || s.region === filters.region) &&
      (filters.status === "all" || s.status === filters.status),
    );

  const [editSchedule, setEditSchedule] = useState<EnrichedSchedule | null>(null);
  const [editName, setEditName] = useState("");
  const [editCron, setEditCron] = useState("");
  const [editMaxRuns, setEditMaxRuns] = useState("");
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [actionLoading, setActionLoading] = useState<number | null>(null);

  // Managing the schedule OBJECT (pause / edit / delete) — the creator or an admin
  // (moderation). Distinct from spending its secrets.
  const canManageSchedule = (s: EnrichedSchedule) => s.createdBy === userId || isAdmin;
  // Enable/Run-Now spend the evalFlow owner's secrets, so the server restricts
  // them to the evalFlow owner (no admin bypass). Use the server-computed
  // canManage bit (owner of the schedule's evalFlow); fail open if it's absent
  // (older API) so a legitimate owner is never blocked.
  const canRunOrResume = (s: EnrichedSchedule) => s.canManage ?? (s.createdBy === userId);
  // Show the dropdown if the user can do ANY action; each item is gated below:
  // pause/edit/delete → canManageSchedule, run-now/resume → canRunOrResume (owner),
  // extend → s.canExtend (owner-or-org). So a canExtend-only org manager sees only
  // Extend, not destructive actions.
  const canOpenMenu = (s: EnrichedSchedule) => canManageSchedule(s) || canRunOrResume(s) || !!s.canExtend;

  const refetchAll = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/eval-schedules"] });
  };

  // Surface a failed schedule action (e.g. a 403 from the owner-only gate) instead
  // of silently no-op'ing. Returns true on success.
  const checkRes = async (res: Response, action: string): Promise<boolean> => {
    if (res.ok) return true;
    const msg = await res.json().then((d) => d?.error).catch(() => null);
    toast({ title: `Couldn't ${action}`, description: msg ?? `Request failed (${res.status})`, variant: "destructive" });
    return false;
  };

  const toggleEnabled = async (s: EnrichedSchedule) => {
    setActionLoading(s.id);
    const res = await fetch(`/api/eval-schedules/${s.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ isEnabled: !s.isEnabled }),
    });
    await checkRes(res, s.isEnabled ? "pause the schedule" : "resume the schedule");
    refetchAll();
    setActionLoading(null);
  };

  const extendSchedule = async (id: number) => {
    setActionLoading(id);
    const res = await fetch(`/api/eval-schedules/${id}/extend`, { method: "POST", credentials: "include" });
    if (await checkRes(res, "extend the schedule")) {
      toast({ title: "Schedule extended", description: "Active for another 90 days." });
    }
    refetchAll();
    setActionLoading(null);
  };

  const runNow = async (id: number) => {
    setActionLoading(id);
    const res = await fetch(`/api/eval-schedules/${id}/run-now`, {
      method: "POST",
      credentials: "include",
    });
    await checkRes(res, "run the schedule");
    refetchAll();
    queryClient.invalidateQueries({ queryKey: ["/api/eval-jobs"] });
    setActionLoading(null);
  };

  const openEdit = (s: EnrichedSchedule) => {
    setEditSchedule(s);
    setEditName(s.name);
    setEditCron(s.cronExpression ?? "");
    setEditMaxRuns(s.maxRuns != null ? String(s.maxRuns) : "");
  };

  const submitEdit = async () => {
    if (!editSchedule) return;
    const body: Record<string, unknown> = { name: editName };
    if (editSchedule.scheduleType === "recurring") {
      body.cronExpression = editCron;
      body.maxRuns = editMaxRuns ? parseInt(editMaxRuns) : null;
    }
    const res = await fetch(`/api/eval-schedules/${editSchedule.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body),
    });
    if (!(await checkRes(res, "update the schedule"))) return; // keep dialog open on failure
    setEditSchedule(null);
    refetchAll();
  };

  const confirmDelete = async () => {
    if (deleteId == null) return;
    await fetch(`/api/eval-schedules/${deleteId}`, {
      method: "DELETE",
      credentials: "include",
    });
    setDeleteId(null);
    setDeleteConfirmText("");
    refetchAll();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <FilterSelect label="Eval Flow" value={filters.evalFlowId} wide testId="select-schedule-eval-flow"
          options={[{ value: "all", label: "All Eval Flows" }, ...flowOptions]}
          fallbackLabel={`Eval Flow #${filters.evalFlowId}`}
          onChange={(evalFlowId) => onFiltersChange({ ...filters, evalFlowId })} />
        <FilterSelect label="Region" value={filters.region} testId="select-schedule-region"
          options={[{ value: "all", label: "All Regions" }, ...regionOptions]}
          fallbackLabel={formatRegion(filters.region, regionLocations)}
          onChange={(region) => onFiltersChange({ ...filters, region })} />
        <FilterSelect label="Status" value={filters.status} options={SCHEDULE_STATUSES} testId="select-schedule-status"
          onChange={(status) => onFiltersChange({ ...filters, status })} />
        {hasActiveFilters && (
          <Button variant="ghost" size="sm" onClick={() => onFiltersChange(DEFAULT_SCHEDULE_FILTERS)}>Clear filters</Button>
        )}
      </div>
      <Card>
        <CardHeader>
          <CardDescription>
            {schedules ? `${shownSchedules.length} schedule${shownSchedules.length !== 1 ? "s" : ""}` : isLoadingError ? "Schedules unavailable" : "Loading..."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-4">
              {[1, 2, 3].map((i) => <Skeleton key={i} className="h-12 w-full" />)}
            </div>
          ) : isLoadingError ? (
            <p role="alert" className="py-8 text-center text-muted-foreground">Could not load schedules.</p>
          ) : shownSchedules.length > 0 ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Eval Flow</TableHead>
                  <TableHead>Region</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Cron</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Next Run</TableHead>
                  <TableHead>Last Run</TableHead>
                  <TableHead>Runs</TableHead>
                  <TableHead>Creator</TableHead>
                  <TableHead className="w-[50px]"></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shownSchedules.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-medium">{s.name}</TableCell>
                    <TableCell>{s.evalFlowName}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <Badge variant="outline">{formatRegion(s.region, regionLocations)}</Badge>
                        <Badge variant="secondary" className="text-xs">{s.targetTier}</Badge>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant="secondary">{s.scheduleType}</Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{s.cronExpression ?? "-"}</TableCell>
                    <TableCell>
                      {(() => {
                        const status = s.status;
                        // active=blue (amber if expiring soon), paused=gray, inactive/expired=red
                        const cls = status === "inactive"
                          ? "bg-red-600 text-white hover:bg-red-600"
                          : status === "paused"
                          ? "bg-muted text-muted-foreground hover:bg-muted"
                          : s.expiringSoon
                          ? "bg-amber-500 text-white hover:bg-amber-500"
                          : "bg-blue-600 text-white hover:bg-blue-600";
                        const label = status === "inactive" ? "expired" : status;
                        let expiryText = "";
                        if (s.expiresAt) {
                          const days = Math.round((new Date(s.expiresAt).getTime() - Date.now()) / 86400000);
                          expiryText = status === "inactive"
                            ? (days === 0 ? "expired today" : `expired ${Math.abs(days)}d ago`)
                            : (days === 0 ? "expires today" : `expires in ${days}d`);
                        }
                        return (
                          <div className="flex flex-col gap-0.5">
                            {s.dispatchBlocked ? (
                              <div className="flex items-center gap-1">
                                <Badge className={cls} data-testid={`status-schedule-${s.id}`}>{label}</Badge>
                                <Badge variant="outline" title={s.dispatchBlocked.detail}>Orgs disabled</Badge>
                              </div>
                            ) : (
                              <Badge className={cls} data-testid={`status-schedule-${s.id}`}>{label}</Badge>
                            )}
                            {expiryText && (
                              <span className={`text-[10px] ${s.expiringSoon ? "text-amber-600" : status === "inactive" ? "text-red-600" : "text-muted-foreground"}`}>
                                {expiryText}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {s.nextRunAt ? format(new Date(s.nextRunAt), "MM/dd HH:mm") : "-"}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {s.lastRunAt ? formatSmartTimestamp(s.lastRunAt) : "-"}
                    </TableCell>
                    <TableCell className="font-mono">
                      {s.runCount}{s.maxRuns != null ? `/${s.maxRuns}` : ""}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">{s.creatorName}</TableCell>
                    <TableCell>
                      {canOpenMenu(s) && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon" className="h-8 w-8" disabled={actionLoading === s.id}>
                              {actionLoading === s.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <MoreHorizontal className="h-4 w-4" />}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {/* Pause/Resume: managing the schedule object. Pause (disable) is a
                                creator/admin action; Resume (enable) resumes spending the
                                owner's secrets, so it's owner-only. */}
                            {(s.isEnabled ? canManageSchedule(s) : canRunOrResume(s)) && (
                              <DropdownMenuItem onClick={() => toggleEnabled(s)}>
                                {s.isEnabled ? <><Pause className="h-4 w-4 mr-2" />Pause</> : <><Play className="h-4 w-4 mr-2" />Resume</>}
                              </DropdownMenuItem>
                            )}
                            {canManageSchedule(s) && (
                              <DropdownMenuItem onClick={() => openEdit(s)}>
                                <Pencil className="h-4 w-4 mr-2" />Edit
                              </DropdownMenuItem>
                            )}
                            {canRunOrResume(s) && (
                              <DropdownMenuItem onClick={() => runNow(s.id)}>
                                <Zap className="h-4 w-4 mr-2" />Run Now
                              </DropdownMenuItem>
                            )}
                            {s.canExtend && (
                              <DropdownMenuItem onClick={() => extendSchedule(s.id)}>
                                <CalendarPlus className="h-4 w-4 mr-2" />Extend 90 days
                              </DropdownMenuItem>
                            )}
                            {canManageSchedule(s) && <DropdownMenuSeparator />}
                            {canManageSchedule(s) && (
                              <DropdownMenuItem className="text-destructive" onClick={() => { setDeleteConfirmText(""); setDeleteId(s.id); }}>
                                <Trash2 className="h-4 w-4 mr-2" />Delete
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              {hasActiveFilters ? "No schedules match the current filters." : "No scheduled jobs yet. Create one from an eval set."}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Edit Dialog */}
      <Dialog open={!!editSchedule} onOpenChange={(open) => { if (!open) setEditSchedule(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Schedule</DialogTitle>
            <DialogDescription>Update schedule settings</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="edit-name">Name</Label>
              <Input id="edit-name" value={editName} onChange={(e) => setEditName(e.target.value)} />
            </div>
            {editSchedule?.scheduleType === "recurring" && (
              <>
                <div className="space-y-2">
                  <Label htmlFor="edit-cron">Cron Expression</Label>
                  <Input id="edit-cron" value={editCron} onChange={(e) => setEditCron(e.target.value)} placeholder="0 */8 * * *" className="font-mono" />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="edit-max-runs">Max Runs (empty = unlimited)</Label>
                  <Input id="edit-max-runs" type="number" value={editMaxRuns} onChange={(e) => setEditMaxRuns(e.target.value)} placeholder="unlimited" />
                </div>
              </>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditSchedule(null)}>Cancel</Button>
            <Button onClick={submitEdit}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation — requires typing the schedule name */}
      <AlertDialog open={deleteId != null} onOpenChange={(open) => { if (!open) { setDeleteId(null); setDeleteConfirmText(""); } }}>
        <AlertDialogContent>
          {(() => {
            const deleteName = schedules?.find((s) => s.id === deleteId)?.name ?? "";
            // Trim both sides so a name with stray surrounding whitespace is still confirmable.
            const confirmed = deleteName.trim().length > 0 && deleteConfirmText.trim() === deleteName.trim();
            return (
              <>
                <AlertDialogHeader>
                  <AlertDialogTitle>Delete Schedule</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will permanently delete the schedule{" "}
                    <span className="font-semibold text-foreground">
                      {deleteName || `#${deleteId}`}
                    </span>
                    . Any jobs already created by it will remain. This action cannot be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <div className="space-y-2">
                  <Label htmlFor="delete-confirm-name">
                    Type <span className="font-semibold text-foreground">{deleteName}</span> to confirm
                  </Label>
                  <Input
                    id="delete-confirm-name"
                    value={deleteConfirmText}
                    onChange={(e) => setDeleteConfirmText(e.target.value)}
                    placeholder={deleteName}
                    autoComplete="off"
                    data-testid="input-delete-confirm"
                  />
                </div>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={confirmDelete}
                    disabled={!confirmed}
                    className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    data-testid="button-confirm-delete-schedule"
                  >
                    Delete
                  </AlertDialogAction>
                </AlertDialogFooter>
              </>
            );
          })()}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const JOB_SCOPE_HELP = "All visible jobs shows every eval job you have permission to view, including jobs on public Eval Flows and Eval Flows you can access in your organization. Vox admins can view all eval jobs.";

function JobsTab({ view }: { view: EvalJobsView }) {
  const [, navigate] = useLocation();
  const { options: regionOptions, data: regionLocations } = useRegionLocationOptions();
  const { status, region, evalFlowId, hours, scope, page } = view.jobs;
  const offset = (page - 1) * JOBS_PAGE_SIZE;
  const url = jobListRequestUrl(view.jobs);

  const { data, isLoading, isLoadingError } = useQuery<{ data: EnrichedEvalJob[]; total: number }>({
    queryKey: [url],
    queryFn: async () => {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch jobs");
      return res.json();
    },
    refetchInterval: hours === "24" ? 10000 : false,
  });

  const jobs = data?.data;
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / JOBS_PAGE_SIZE));

  useEffect(() => {
    if (data && page > totalPages) {
      navigate(evalJobsHref({ ...view, jobs: { ...view.jobs, page: totalPages } }), { replace: true });
    }
  }, [data, page, totalPages, view, navigate]);

  // Only needed for the evalFlow filter dropdown. Provenance (evalFlow/provider/
  // eval-set names) is read from each job's immutable snapshot, so it stays correct
  // after edits/deletes and needs no live joins.
  const { data: evalFlows } = useQuery<EvalFlowType[]>({
    queryKey: ["/api/eval-flows?includePublic=true"],
  });

  const hasActiveFilters = status !== "all" || region !== "all" || evalFlowId !== "all" || hours !== DEFAULT_JOB_FILTERS.hours;
  const changeFilters = (filters: Partial<Omit<JobListView, "page">>) => {
    navigate(evalJobsHref({ ...view, jobs: { ...view.jobs, ...filters, page: 1 } }), { replace: true });
  };
  const pageHref = (page: number) => evalJobsHref({ ...view, jobs: { ...view.jobs, page } });
  const rangeStart = jobs?.length ? offset + 1 : 0;
  const rangeEnd = Math.min(offset + JOBS_PAGE_SIZE, total);

  // Build page numbers to display: current +/- 2, with ellipsis
  const pageNumbers: (number | "ellipsis")[] = [];
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) pageNumbers.push(i);
  } else {
    pageNumbers.push(1);
    if (page > 3) pageNumbers.push("ellipsis");
    for (let i = Math.max(2, page - 1); i <= Math.min(totalPages - 1, page + 1); i++) {
      pageNumbers.push(i);
    }
    if (page < totalPages - 2) pageNumbers.push("ellipsis");
    pageNumbers.push(totalPages);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <FilterSelect label="Time range" value={hours} options={JOB_TIME_RANGES} testId="select-filter-time"
          onChange={(hours) => changeFilters({ hours })} />
        <FilterSelect label="Status" value={status} options={JOB_STATUSES} testId="select-filter-status"
          onChange={(status) => changeFilters({ status })} />
        <FilterSelect label="Region" value={region} testId="select-filter-region"
          options={[{ value: "all", label: "All Regions" }, ...regionOptions]}
          fallbackLabel={formatRegion(region, regionLocations)}
          onChange={(region) => changeFilters({ region })} />
        <FilterSelect label="Eval Flow" value={evalFlowId} wide testId="select-filter-eval-flow"
          options={[{ value: "all", label: "All Eval Flows" }, ...(evalFlows ?? []).map((flow) => ({ value: String(flow.id), label: flow.name }))]}
          fallbackLabel={`Eval Flow #${evalFlowId}`}
          onChange={(evalFlowId) => changeFilters({ evalFlowId })} />

        {hasActiveFilters && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => changeFilters(DEFAULT_JOB_FILTERS)}
          >
            Clear filters
          </Button>
        )}

        <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
          <span id="job-scope-label" className="text-sm text-muted-foreground">Job scope</span>
          <ToggleGroup
            type="single"
            role="radiogroup"
            aria-labelledby="job-scope-label"
            value={scope}
            onValueChange={(value) => {
              if (value === "mine" || value === "visible") changeFilters({ scope: value });
            }}
            size="sm"
            className="gap-0 rounded-md border bg-muted/50 p-0.5"
          >
            <ToggleGroupItem value="mine" className="px-2.5 data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm">
              Jobs I started
            </ToggleGroupItem>
            <ToggleGroupItem value="visible" className="px-2.5 data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm">
              All visible jobs
            </ToggleGroupItem>
          </ToggleGroup>
          <Popover>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <PopoverTrigger asChild>
                    <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" aria-label="About All visible jobs">
                      <Info className="h-4 w-4" />
                    </Button>
                  </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent className="max-w-64">{JOB_SCOPE_HELP}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
            <PopoverContent aria-label="About All visible jobs" align="end" className="text-sm">
              {JOB_SCOPE_HELP}
            </PopoverContent>
          </Popover>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardDescription>
            {data
              ? total > JOBS_PAGE_SIZE && jobs?.length
                ? `${rangeStart}-${rangeEnd} of ${total} jobs`
                : `${total} job${total !== 1 ? "s" : ""}`
              : isLoadingError ? "Jobs unavailable" : "Loading..."}
            {" \u00b7 "}
            {JOB_TIME_RANGES.find((range) => range.value === hours)?.label.toLowerCase()}
            {hours === "24" ? " \u00b7 auto-refreshes every 10s" : ""}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-4">
              {[1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : isLoadingError ? (
            <p role="alert" className="py-8 text-center text-muted-foreground">Could not load jobs. Check the filters and try again.</p>
          ) : jobs && jobs.length > 0 ? (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>ID</TableHead>
                    <TableHead>Eval Flow</TableHead>
                    <TableHead>Provider</TableHead>
                    <TableHead>Eval Set</TableHead>
                    <TableHead>Creator</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Region</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Completed</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {jobs.map((job) => {
                    const shownStatus = job.cancelledAt ? "cancelled" : job.status;
                    const cfg = STATUS_CONFIG[shownStatus] ?? STATUS_CONFIG.pending;
                    const StatusIcon = cfg.icon;
                    return (
                      <TableRow key={job.id} data-testid={`row-job-${job.id}`}>
                        <TableCell className="font-mono">
                          <div className="flex items-center gap-1">
                            <Link href={jobDetailHref(job.id, view)}>
                              <span className="text-primary hover:underline cursor-pointer">#{job.id}</span>
                            </Link>
                            {job.transport === "phone" && (
                              <Badge variant="outline" className="gap-1 text-xs" data-testid={`badge-phone-job-${job.id}`}>
                                <Phone className="h-3 w-3" /> Phone
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="font-medium">
                          {job.evalFlowId != null ? (
                            <Link href={`/console/eval-flows/${job.evalFlowId}`}>
                              <span className="text-primary hover:underline cursor-pointer">
                                {job.snapshot?.evalFlow?.name ?? `EvalFlow #${job.evalFlowId}`}
                              </span>
                            </Link>
                          ) : (
                            // Eval Flow deleted — snapshot name only (no link).
                            <span title="Eval Flow deleted">{job.snapshot?.evalFlow?.name ?? "—"}</span>
                          )}
                        </TableCell>
                        <TableCell className="text-sm">
                          {job.snapshot?.provider?.name ?? "-"}
                        </TableCell>
                        <TableCell className="text-sm">
                          {job.evalSetId != null ? (
                            <Link href="/console/eval-sets">
                              <span className="text-primary hover:underline cursor-pointer">
                                {job.snapshot?.evalSet?.name ?? `#${job.evalSetId}`}
                              </span>
                            </Link>
                          ) : (
                            <span title="Eval set deleted">{job.snapshot?.evalSet?.name ?? "—"}</span>
                          )}
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {job.creatorName || "-"}
                        </TableCell>
                        <TableCell>
                          {job.type === "scheduled" ? (
                            <Badge variant="outline" className="gap-1">
                              <CalendarClock className="h-3 w-3" />
                              scheduled
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="gap-1">
                              <MousePointerClick className="h-3 w-3" />
                              manual
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1">
                            <Badge variant="outline">
                              {job.siteId ? formatSite(job.siteId) : formatRegion(job.targetRegion ?? "")}
                            </Badge>
                            {!job.siteId && job.targetTier && (
                              <Badge variant="secondary" className="text-xs">{job.targetTier}</Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant={cfg.variant} className="gap-1">
                              <StatusIcon className={`h-3 w-3${job.status === "running" ? " animate-spin" : ""}`} />
                              {shownStatus}
                            </Badge>
                            {job.responseRate != null && job.responseRate < 1 && (
                              <Badge
                                className="gap-1 bg-amber-500 text-white hover:bg-amber-500"
                                title={`Agent responded to ${Math.round(job.responseRate * 100)}% of prompts`}
                                data-testid={`badge-partial-${job.id}`}
                              >
                                <AlertTriangle className="h-3 w-3" /> Partial
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {formatSmartTimestamp(job.createdAt)}
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {job.completedAt ? formatSmartTimestamp(job.completedAt) : "-"}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>

              {totalPages > 1 && (
                <div className="mt-4">
                  <Pagination>
                    <PaginationContent>
                      <PaginationItem>
                        {page <= 1 ? (
                          <PaginationPrevious aria-disabled className="opacity-50" />
                        ) : (
                          <Link asChild href={pageHref(page - 1)}><PaginationPrevious /></Link>
                        )}
                      </PaginationItem>
                      {pageNumbers.map((p, i) =>
                        p === "ellipsis" ? (
                          <PaginationItem key={`e-${i}`}>
                            <PaginationEllipsis />
                          </PaginationItem>
                        ) : (
                          <PaginationItem key={p}>
                            <Link asChild href={pageHref(p)}>
                              <PaginationLink isActive={p === page}>{p}</PaginationLink>
                            </Link>
                          </PaginationItem>
                        )
                      )}
                      <PaginationItem>
                        {page >= totalPages ? (
                          <PaginationNext aria-disabled className="opacity-50" />
                        ) : (
                          <Link asChild href={pageHref(page + 1)}><PaginationNext /></Link>
                        )}
                      </PaginationItem>
                    </PaginationContent>
                  </Pagination>
                </div>
              )}
            </>
          ) : (
            <div className="text-center py-8 text-muted-foreground">
              {hasActiveFilters
                ? "No jobs match the current filters."
                : "No eval jobs yet. Run an evaluation from an Eval Flow or eval set to create one."}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default function ConsoleEvalJobs() {
  const [, navigate] = useLocation();
  const search = useSearch();
  const view = useMemo(() => readEvalJobsView(search), [search]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Eval Jobs</h1>
        <p className="text-muted-foreground">Manage schedules and monitor job execution</p>
      </div>

      <Tabs value={view.tab} onValueChange={(tab) => navigate(evalJobsHref({ ...view, tab: tab === "jobs" ? "jobs" : "schedules" }))}>
        <TabsList>
          <TabsTrigger value="schedules">
            <CalendarClock className="h-4 w-4 mr-2" />
            Schedules
          </TabsTrigger>
          <TabsTrigger value="jobs">
            <ClipboardList className="h-4 w-4 mr-2" />
            Jobs
          </TabsTrigger>
        </TabsList>

        <TabsContent value="schedules" className="mt-4">
          <ScheduledJobsBlock filters={view.schedules}
            onFiltersChange={(schedules) => navigate(evalJobsHref({ ...view, schedules }), { replace: true })} />
        </TabsContent>

        <TabsContent value="jobs" className="mt-4">
          <JobsTab view={view} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
