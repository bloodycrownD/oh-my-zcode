import type { IFileWatcherService } from "@zcode/services";
import { useWatchedFileReload } from "@/hooks/useWatchedFileReload.js";

export function usePptxFileWatch({
  filePath,
  fileWatcherService,
}: {
  filePath: string | null;
  fileWatcherService: IFileWatcherService;
}): { ready: boolean; reloadGeneration: number } {
  return useWatchedFileReload({ filePath, fileWatcherService, logLabel: "PptxFileWatch" });
}
