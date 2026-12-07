export const JOB_STATUSES = [
  { value: "all", label: "All Statuses" },
  { value: "pending", label: "Pending" },
  { value: "running", label: "Running" },
  { value: "completed", label: "Completed" },
  { value: "failed", label: "Failed" },
];

export const JOB_TIME_RANGES = [
  { value: "24", label: "Last 24 hours" },
  { value: "168", label: "Last 7 days" },
  { value: "720", label: "Last 30 days" },
];

export const SCHEDULE_STATUSES = [
  { value: "all", label: "All Statuses" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "inactive", label: "Expired" },
];

export const JOBS_PAGE_SIZE = 50;
const JOBS_PATH = "/console/eval-jobs";

export const DEFAULT_JOB_FILTERS = {
  status: "all",
  region: "all",
  evalFlowId: "all",
  hours: "24",
};

export type JobListView = typeof DEFAULT_JOB_FILTERS & { scope: "mine" | "visible"; page: number };

export const DEFAULT_SCHEDULE_FILTERS = {
  evalFlowId: "all",
  region: "all",
  status: "all",
};

export type ScheduleFilters = typeof DEFAULT_SCHEDULE_FILTERS;

export type EvalJobsView = {
  tab: "jobs" | "schedules";
  jobs: JobListView;
  schedules: ScheduleFilters;
};

function positiveInteger(value: string | null) {
  if (!value || !/^[1-9]\d*$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function readJobListView(params: URLSearchParams): JobListView {
  const status = params.get("status");
  const hours = params.get("hours");
  const flowId = positiveInteger(params.get("evalFlowId"));
  const page = positiveInteger(params.get("page")) ?? 1;
  return {
    scope: params.get("scope") === "visible" ? "visible" : "mine",
    status: JOB_STATUSES.find((option) => option.value === status)?.value ?? DEFAULT_JOB_FILTERS.status,
    hours: JOB_TIME_RANGES.find((option) => option.value === hours)?.value ?? DEFAULT_JOB_FILTERS.hours,
    region: params.get("region") || DEFAULT_JOB_FILTERS.region,
    evalFlowId: flowId ? String(flowId) : DEFAULT_JOB_FILTERS.evalFlowId,
    page: page <= Math.floor(Number.MAX_SAFE_INTEGER / JOBS_PAGE_SIZE) ? page : 1,
  };
}

export function readEvalJobsView(search: string): EvalJobsView {
  const params = new URLSearchParams(search);
  const scheduleFlowId = positiveInteger(params.get("scheduleEvalFlowId"));
  const scheduleStatus = params.get("scheduleStatus");
  return {
    tab: params.get("tab") === "jobs" ? "jobs" : "schedules",
    jobs: readJobListView(params),
    schedules: {
      evalFlowId: scheduleFlowId ? String(scheduleFlowId) : DEFAULT_SCHEDULE_FILTERS.evalFlowId,
      region: params.get("scheduleRegion") || DEFAULT_SCHEDULE_FILTERS.region,
      status: SCHEDULE_STATUSES.find((option) => option.value === scheduleStatus)?.value ?? DEFAULT_SCHEDULE_FILTERS.status,
    },
  };
}

function jobFilterParams(view: JobListView) {
  const params = new URLSearchParams();
  if (view.scope === "visible") params.set("scope", view.scope);
  for (const key of ["hours", "status", "region", "evalFlowId"] as const) {
    if (view[key] !== DEFAULT_JOB_FILTERS[key]) params.set(key, view[key]);
  }
  return params;
}

function evalJobsParams(view: EvalJobsView) {
  const params = jobFilterParams(view.jobs);
  if (view.jobs.page > 1) params.set("page", String(view.jobs.page));
  if (view.schedules.evalFlowId !== "all") params.set("scheduleEvalFlowId", view.schedules.evalFlowId);
  if (view.schedules.region !== "all") params.set("scheduleRegion", view.schedules.region);
  if (view.schedules.status !== "all") params.set("scheduleStatus", view.schedules.status);
  return params;
}

export function evalJobsHref(view: EvalJobsView) {
  const query = evalJobsParams(view).toString();
  return `${JOBS_PATH}?tab=${view.tab}${query ? `&${query}` : ""}`;
}

export function jobDetailHref(jobId: number, view: EvalJobsView) {
  const query = evalJobsParams(view).toString();
  return `${JOBS_PATH}/${jobId}${query ? `?${query}` : ""}`;
}

export function jobListRequestUrl(view: JobListView) {
  const params = jobFilterParams(view);
  params.set("hours", view.hours);
  params.set("limit", String(JOBS_PAGE_SIZE));
  if (view.page > 1) params.set("offset", String((view.page - 1) * JOBS_PAGE_SIZE));
  return `/api/eval-jobs?${params.toString()}`;
}
