#include "uninstall_entry.h"
#include "data_location.h"

#include <windows.h>
#include <commctrl.h>
#include <shellapi.h>
#include <tlhelp32.h>

#include <cstdio>
#include <string_view>
#include <vector>

#pragma comment(linker, "/manifestdependency:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\"")

namespace {
namespace fs = std::filesystem;
namespace entry = DreamFlutterUninstall;
constexpr auto kWaitForExit = 30000;
constexpr auto kWaitForUninstall = 300000;

class Handle {
 public:
  explicit Handle(HANDLE handle = nullptr) : handle_(handle) {}
  ~Handle() { if (get()) CloseHandle(handle_); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  HANDLE get() const { return handle_ == INVALID_HANDLE_VALUE ? nullptr : handle_; }
 private:
  HANDLE handle_;
};

std::wstring Quote(const fs::path& path) { return L"\"" + path.wstring() + L"\""; }

fs::path SystemDirectory() {
  wchar_t dir[MAX_PATH];
  const UINT length = GetSystemDirectoryW(dir, MAX_PATH);
  return length && length < MAX_PATH ? fs::path(std::wstring(dir, length)) : fs::path();
}

PROCESS_INFORMATION Start(const fs::path& executable, const std::wstring& arguments, HANDLE inherited = nullptr) {
  PROCESS_INFORMATION process{};
  std::wstring command = Quote(executable) + L" " + arguments;
  const auto cwd = SystemDirectory();
  if (cwd.empty()) return process;
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = inherited ? sizeof(startup) : sizeof(STARTUPINFOW);
  SIZE_T buffer_size = 0;
  std::vector<BYTE> buffer;
  if (inherited) {
    InitializeProcThreadAttributeList(nullptr, 1, 0, &buffer_size);
    buffer.resize(buffer_size);
    startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(buffer.data());
    if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &buffer_size)) return process;
    if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                   &inherited, sizeof(inherited), nullptr, nullptr)) {
      DeleteProcThreadAttributeList(startup.lpAttributeList);
      return process;
    }
  }
  const DWORD flags = CREATE_NO_WINDOW | (inherited ? EXTENDED_STARTUPINFO_PRESENT : 0);
  CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, inherited != nullptr,
                 flags, nullptr, cwd.c_str(), &startup.StartupInfo, &process);
  if (inherited) DeleteProcThreadAttributeList(startup.lpAttributeList);
  return process;
}

bool Run(const fs::path& executable, const std::wstring& arguments) {
  const auto child = Start(executable, arguments);
  const Handle process(child.hProcess), thread(child.hThread);
  DWORD status = 1;
  return process.get() && WaitForSingleObject(process.get(), INFINITE) == WAIT_OBJECT_0 &&
         GetExitCodeProcess(process.get(), &status) && status == 0;
}

bool SameImage(HANDLE process, const fs::path& expected) {
  wchar_t image[32768];
  DWORD length = static_cast<DWORD>(std::size(image));
  return QueryFullProcessImageNameW(process, 0, image, &length) &&
         CompareStringOrdinal(NormalizeDataPath(fs::path(std::wstring(image, length))).c_str(),
                              -1, expected.c_str(), -1, TRUE) == CSTR_EQUAL;
}

BOOL CALLBACK CloseWindowForUninstall(HWND window, LPARAM value) {
  DWORD pid = 0;
  GetWindowThreadProcessId(window, &pid);
  if (pid == static_cast<DWORD>(value)) {
    wchar_t name[64];
    if (GetClassNameW(window, name, static_cast<int>(std::size(name))) &&
        wcscmp(name, L"FLUTTER_RUNNER_WIN32_WINDOW") == 0) {
      PostMessageW(window, entry::CloseWindowMessage(), 0, 0);
    }
  }
  return TRUE;
}

bool WaitForWindows(const fs::path& executable) {
  const Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  PROCESSENTRY32W item{};
  item.dwSize = sizeof(item);
  if (!snapshot.get() || !Process32FirstW(snapshot.get(), &item)) return false;
  do {
    if (_wcsicmp(item.szExeFile, executable.filename().c_str()) != 0) continue;
    const Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, item.th32ProcessID));
    if (!process.get()) {
      if (GetLastError() == ERROR_INVALID_PARAMETER) continue;  // Already exited.
      return false;
    }
    if (!SameImage(process.get(), executable) || WaitForSingleObject(process.get(), 1000) == WAIT_OBJECT_0) continue;
    // The authenticated shutdown handles a running Core. This also closes a first-run window with no Core.
    EnumWindows(CloseWindowForUninstall, static_cast<LPARAM>(item.th32ProcessID));
    if (WaitForSingleObject(process.get(), kWaitForExit) != WAIT_OBJECT_0) return false;
  } while (Process32NextW(snapshot.get(), &item));
  return GetLastError() == ERROR_NO_MORE_FILES;
}

DWORD ParsePid(wchar_t* value) {
  wchar_t* end = nullptr;
  const unsigned long id = wcstoul(value, &end, 10);
  return end != value && *end == 0 ? id : 0;
}

enum class Handoff { cancelled, ready, window_open };

Handoff AwaitApplicationHandoff(const entry::Installation& install, wchar_t** args) {
  const DWORD window_id = ParsePid(args[3]), core_id = ParsePid(args[4]);
  if (!window_id || !core_id || window_id == core_id) return Handoff::cancelled;
  const Handle window(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, window_id));
  const Handle core(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, core_id));
  if (!window.get() || !core.get() || !SameImage(window.get(), install.root / L"current" / L"app" / L"dreamflutter.exe") ||
      !SameImage(core.get(), install.root / L"current" / L"runtime" / L"node.exe")) return Handoff::cancelled;
  DWORD count = 0;
  if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), "ready\n", 6, &count, nullptr) || count != 6) return Handoff::cancelled;
  char byte = 0;
  if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), &byte, 1, &count, nullptr) || count != 1 || byte != '1') return Handoff::cancelled;
  HANDLE waiting[] = {window.get(), core.get()};
  return WaitForMultipleObjects(2, waiting, TRUE, kWaitForExit) == WAIT_OBJECT_0 ? Handoff::ready : Handoff::window_open;
}

enum class Result : DWORD { ok, prepare_failed, window_open, remove_failed, timed_out };

const wchar_t* FailureText(Result result) {
  switch (result) {
    case Result::prepare_failed: return L"卸载准备未完成。请先退出 DreamFlutter 并结束正在运行的任务，再试一次。";
    case Result::window_open: return L"DreamFlutter 窗口仍在运行。请从系统托盘退出 DreamFlutter 后再卸载。";
    case Result::timed_out: return L"卸载耗时较长，仍在后台继续。请等几分钟再打开 Windows 应用列表查看结果。";
    default: return L"卸载未完成。请检查 Windows 应用列表和安装目录，然后再试一次。";
  }
}

Result Uninstall(const entry::Installation& install) {
  const auto current = install.root / L"current";
  const auto node = current / L"runtime" / L"node.exe";
  const auto preflight = L"--disable-warning=ExperimentalWarning " + Quote(current / L"core" / L"src" / L"uninstall" / L"preflight.ts") +
                         L" " + Quote(install.root);
  if (!Run(node, preflight + L" --stop")) return Result::prepare_failed;
  if (!WaitForWindows(current / L"app" / L"dreamflutter.exe")) return Result::window_open;
  if (!Run(node, preflight)) return Result::prepare_failed;
  if (!Run(install.root / L"Update.exe", L"uninstall --silent")) return Result::remove_failed;
  std::error_code error;
  if (fs::exists(current / L"sq.version", error) || error || entry::IsRegistered(install)) return Result::remove_failed;
  return Result::ok;
}

struct Progress {
  HANDLE worker;
  ULONGLONG deadline;
};

HRESULT CALLBACK ProgressCallback(HWND dialog, UINT message, WPARAM, LPARAM, LONG_PTR context) {
  const auto& progress = *reinterpret_cast<const Progress*>(context);
  if (message == TDN_CREATED) SendMessageW(dialog, TDM_SET_PROGRESS_BAR_MARQUEE, TRUE, 0);
  if (message == TDN_TIMER && (WaitForSingleObject(progress.worker, 0) == WAIT_OBJECT_0 ||
                               GetTickCount64() >= progress.deadline)) {
    SendMessageW(dialog, TDM_CLICK_BUTTON, IDCANCEL, 0);
  }
  return S_OK;
}

Result RunWithProgress(const entry::Installation& install, bool quiet, HANDLE running) {
  const auto event = std::to_wstring(reinterpret_cast<UINT_PTR>(running));
  const auto owner = std::to_wstring(GetCurrentProcessId());
  const auto child = Start(install.entry, L"--worker " + Quote(install.root) + L" " + event + L" " + owner, running);
  const Handle worker(child.hProcess), thread(child.hThread);
  if (!worker.get()) return Result::prepare_failed;
  Progress progress{worker.get(), GetTickCount64() + kWaitForUninstall};
  if (!quiet) {
    const TASKDIALOG_BUTTON hide{IDCANCEL, L"隐藏"};
    TASKDIALOGCONFIG config{};
    config.cbSize = sizeof(config);
    config.dwFlags = TDF_SHOW_MARQUEE_PROGRESS_BAR | TDF_CALLBACK_TIMER | TDF_ALLOW_DIALOG_CANCELLATION;
    config.pszWindowTitle = install.title.c_str();
    config.pszMainInstruction = L"正在卸载 DreamFlutter…";
    config.cButtons = 1;
    config.pButtons = &hide;
    config.pfCallback = ProgressCallback;
    config.lpCallbackData = reinterpret_cast<LONG_PTR>(&progress);
    TaskDialogIndirect(&config, nullptr, nullptr, nullptr);
  }
  const auto now = GetTickCount64();
  const auto remaining = now < progress.deadline ? static_cast<DWORD>(progress.deadline - now) : 0;
  const DWORD wait = WaitForSingleObject(worker.get(), remaining);
  if (wait == WAIT_TIMEOUT) return Result::timed_out;
  DWORD status = 1;
  return wait == WAIT_OBJECT_0 && GetExitCodeProcess(worker.get(), &status)
      ? static_cast<Result>(status) : Result::remove_failed;
}

void DeleteEntryOnExit(const entry::Installation& install, DWORD owner) {
  const auto powershell = SystemDirectory() / L"WindowsPowerShell" / L"v1.0" / L"powershell.exe";
  const auto key = L"Registry::HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" + install.pack_id;
  SetEnvironmentVariableW(L"DREAMFLUTTER_UNINSTALL_ENTRY", install.entry.c_str());
  SetEnvironmentVariableW(L"DREAMFLUTTER_UNINSTALL_KEY", key.c_str());
  SetEnvironmentVariableW(L"DREAMFLUTTER_UNINSTALL_PID", std::to_wstring(GetCurrentProcessId()).c_str());
  SetEnvironmentVariableW(L"DREAMFLUTTER_UNINSTALL_OWNER", std::to_wstring(owner).c_str());
  const auto child = Start(powershell, L"-NoProfile -NonInteractive -Command \"Wait-Process -Id @($env:DREAMFLUTTER_UNINSTALL_PID, $env:DREAMFLUTTER_UNINSTALL_OWNER) -Timeout 10 -ErrorAction SilentlyContinue; if (-not (Test-Path -LiteralPath $env:DREAMFLUTTER_UNINSTALL_KEY)) { Remove-Item -LiteralPath $env:DREAMFLUTTER_UNINSTALL_ENTRY -ErrorAction SilentlyContinue }\"");
  const Handle process(child.hProcess), thread(child.hThread);
}

int Main(int argc, wchar_t** args) {
  if (argc < 2) return ERROR_INVALID_PARAMETER;
  const std::wstring_view mode(args[1]);
  const auto self = entry::ExecutablePath();
  if (self.empty()) return ERROR_FILE_NOT_FOUND;
  if ((mode == L"--register" || mode == L"--locate") && argc == 2) {
    const auto current = self.parent_path().parent_path();
    if (_wcsicmp(current.filename().c_str(), L"current") != 0) return ERROR_FILE_NOT_FOUND;
    if (mode == L"--register") return entry::Register(current.parent_path(), true) ? 0 : ERROR_INVALID_DATA;
    const auto installation = entry::Find(current.parent_path());
    if (!installation) return ERROR_FILE_NOT_FOUND;
    std::error_code error;
    if ((!entry::IsRegistered(*installation) || !fs::is_regular_file(installation->entry, error)) &&
        !entry::Register(installation->root, false)) return ERROR_FILE_NOT_FOUND;
    const auto path = installation->entry.u8string();
    DWORD written = 0;
    return WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), path.data(), static_cast<DWORD>(path.size()), &written, nullptr) &&
           written == path.size() ? 0 : ERROR_WRITE_FAULT;
  }
  if (mode == L"--error" && argc == 4) {
    const auto result = static_cast<Result>(ParsePid(args[3]));
    MessageBoxW(nullptr, FailureText(result), args[2], MB_OK | MB_ICONWARNING | MB_TOPMOST | MB_SETFOREGROUND);
    return 0;
  }
  const bool interactive = mode == L"--interactive", quiet = mode == L"--quiet", app = mode == L"--app";
  const bool worker = mode == L"--worker";
  if (!((argc == 3 && (interactive || quiet)) || (argc == 5 && (app || worker)))) return ERROR_INVALID_PARAMETER;
  const auto installation = entry::Find(args[2]);
  if (!installation) return app || worker ? ERROR_FILE_NOT_FOUND : 0;  // The first request may already have removed it.
  const auto& install = *installation;
  if (_wcsicmp(NormalizeDataPath(self).c_str(), NormalizeDataPath(install.entry).c_str()) != 0) return ERROR_INVALID_DATA;
  if (worker) {
    const Handle running(reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(std::stoull(args[3]))));
    const auto owner = ParsePid(args[4]);
    if (!running.get() || !owner || WaitForSingleObject(running.get(), 0) != WAIT_OBJECT_0 ||
        !entry::IsRegistered(install)) return ERROR_INVALID_DATA;
    const auto result = Uninstall(install);
    if (result == Result::ok) DeleteEntryOnExit(install, owner);
    return static_cast<int>(result);
  }
  const Handle lock(CreateMutexW(nullptr, FALSE, install.mutex.c_str()));
  if (!lock.get()) return ERROR_OPEN_FAILED;
  const DWORD acquired = WaitForSingleObject(lock.get(), 0);
  if (acquired == WAIT_TIMEOUT) return app ? ERROR_BUSY : 0;
  if (acquired != WAIT_OBJECT_0 && acquired != WAIT_ABANDONED) return ERROR_OPEN_FAILED;
  const Handle active(OpenEventW(SYNCHRONIZE, FALSE, install.RunningEvent().c_str()));
  if (active.get()) return app ? ERROR_BUSY : 0;
  if (!entry::IsRegistered(install)) return app ? ERROR_INVALID_DATA : 0;
  if (interactive && MessageBoxW(nullptr, L"要卸载 DreamFlutter 并清理本次安装的数据吗？如需保留数据，请取消并到 DreamFlutter 设置中选择保留数据再卸载。",
                                 install.title.c_str(), MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING | MB_TOPMOST | MB_SETFOREGROUND) != IDYES) return 0;
  SECURITY_ATTRIBUTES inherited{sizeof(inherited), nullptr, TRUE};
  const Handle running(CreateEventW(&inherited, TRUE, TRUE, install.RunningEvent().c_str()));
  if (!running.get()) return ERROR_OPEN_FAILED;
  const auto handoff = app ? AwaitApplicationHandoff(install, args) : Handoff::ready;
  if (handoff == Handoff::cancelled) return ERROR_CANCELLED;
  const auto result = handoff == Handoff::window_open ? Result::window_open : RunWithProgress(install, quiet, running.get());
  if (result == Result::ok) return 0;
  if (!quiet) {
    const auto child = Start(self, L"--error " + Quote(install.title) + L" " + std::to_wstring(static_cast<int>(result)));
    const Handle process(child.hProcess), thread(child.hThread);
    if (process.get()) AllowSetForegroundWindow(child.dwProcessId);
  }
  return ERROR_INSTALL_FAILURE;
}
}  // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  int argc = 0;
  auto args = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!args) return ERROR_INVALID_PARAMETER;
  int status = ERROR_INSTALL_FAILURE;
  try { status = Main(argc, args); } catch (...) {}
  LocalFree(args);
  return status;
}
