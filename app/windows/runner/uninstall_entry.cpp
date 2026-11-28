#include "uninstall_entry.h"

#include "data_location.h"
#include <windows.h>
#include <shlobj.h>

#include <fstream>
#include <iterator>

namespace DreamFlutterUninstall {
namespace {
namespace fs = std::filesystem;
constexpr wchar_t kUninstallKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\";
constexpr wchar_t kExeName[] = L"dreamflutter_uninstall.exe";

bool Equal(const std::wstring& left, const std::wstring& right) {
  return CompareStringOrdinal(left.c_str(), -1, right.c_str(), -1, TRUE) == CSTR_EQUAL;
}

std::wstring ReadValue(HKEY key, const wchar_t* name) {
  wchar_t buffer[32768]{};
  DWORD bytes = sizeof(buffer);
  return RegGetValueW(key, nullptr, name, RRF_RT_REG_SZ, nullptr, buffer, &bytes) == ERROR_SUCCESS
      ? std::wstring(buffer) : std::wstring();
}

bool WriteValue(HKEY key, const wchar_t* name, const std::wstring& value) {
  return RegSetValueExW(key, name, 0, REG_SZ, reinterpret_cast<const BYTE*>(value.c_str()),
                        static_cast<DWORD>((value.size() + 1) * sizeof(wchar_t))) == ERROR_SUCCESS;
}

std::wstring Command(const Installation& install, const wchar_t* mode) {
  return L"\"" + install.entry.wstring() + L"\" " + mode + L" \"" + install.root.wstring() + L"\"";
}

struct RegistryEntry {
  HKEY key = nullptr;
  std::filesystem::path location;
  std::wstring ordinary;
  std::wstring quiet;

  RegistryEntry(const Installation& install, REGSAM access) {
    const auto subkey = kUninstallKey + install.pack_id;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, subkey.c_str(), 0, access, &key) != ERROR_SUCCESS) return;
    location = ReadValue(key, L"InstallLocation");
    if (!Equal(NormalizeDataPath(location).native(), install.root.native())) {
      RegCloseKey(key);
      key = nullptr;
      return;
    }
    ordinary = ReadValue(key, L"UninstallString");
    quiet = ReadValue(key, L"QuietUninstallString");
  }

  ~RegistryEntry() { if (key) RegCloseKey(key); }
  RegistryEntry(const RegistryEntry&) = delete;
  RegistryEntry& operator=(const RegistryEntry&) = delete;
};

bool SyncExecutable(const Installation& install) {
  const auto source = install.root / L"current" / L"app" / kExeName;
  const auto folder = install.entry.parent_path();
  std::error_code error;
  fs::create_directories(folder, error);
  if (error) return false;
  auto pending = install.entry;
  pending += L".new-" + std::to_wstring(GetCurrentProcessId());
  if (!CopyFileW(source.c_str(), pending.c_str(), TRUE)) return false;
  if (MoveFileExW(pending.c_str(), install.entry.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) return true;
  DeleteFileW(pending.c_str());
  return false;
}
}  // namespace

fs::path ExecutablePath() {
  wchar_t exe[32768];
  const DWORD length = GetModuleFileNameW(nullptr, exe, static_cast<DWORD>(std::size(exe)));
  return length > 0 && length < std::size(exe) ? fs::path(std::wstring(exe, length)) : fs::path();
}

std::optional<Installation> Find(const fs::path& path) {
  const auto root = NormalizeDataPath(path);
  if (!root.is_absolute() || root == root.root_path()) return std::nullopt;
  std::error_code error;
  if (!fs::is_regular_file(root / L"Update.exe", error) || fs::exists(root / L".portable", error) || error) return std::nullopt;
  const auto manifest = root / L"current" / L"sq.version";
  if (fs::file_size(manifest, error) > 131072 || error) return std::nullopt;
  std::ifstream file(manifest, std::ios::binary);
  const std::string contents((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
  auto pack_id = L"DreamFlutter";
  auto title = L"卸载 DreamFlutter";
  if (contents.find("<id>DreamFlutterClean</id>") != std::string::npos) {
    pack_id = L"DreamFlutterClean";
    title = L"卸载 DreamFlutter 纯净版";
  } else if (contents.find("<id>DreamFlutter</id>") == std::string::npos) {
    return std::nullopt;
  }
  wchar_t configured[32768];
  const DWORD length = GetEnvironmentVariableW(L"LOCALAPPDATA", configured, static_cast<DWORD>(std::size(configured)));
  auto local_dir = length && length < std::size(configured) ? fs::path(std::wstring(configured, length)) : fs::path();
  if (!local_dir.is_absolute()) {
    PWSTR local = nullptr;
    if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DONT_VERIFY, nullptr, &local))) return std::nullopt;
    local_dir = local;
    CoTaskMemFree(local);
  }
  wchar_t hash[32];
  swprintf_s(hash, L"%016llx", DataPathHash(root));
  const auto entry = local_dir / L"DreamFlutterUninstall" / (std::wstring(pack_id) + L"-" + hash + L".exe");
  const auto relative = NormalizeDataPath(entry.parent_path()).lexically_relative(root);
  if (!relative.empty() && *relative.begin() != L"..") return std::nullopt;
  return Installation{root, entry, pack_id, title, std::wstring(L"Local\\DreamFlutter-Uninstall-") + hash};
}

bool IsRegistered(const Installation& install) {
  const RegistryEntry entry(install, KEY_QUERY_VALUE);
  return entry.key && Equal(entry.ordinary, Command(install, L"--interactive")) &&
         Equal(entry.quiet, Command(install, L"--quiet"));
}

bool Register(const fs::path& root, bool refresh) {
  const auto installation = Find(root);
  if (!installation) return false;
  const auto& install = *installation;
  const HANDLE lock = CreateMutexW(nullptr, FALSE, install.mutex.c_str());
  if (!lock) return false;
  const DWORD acquired = WaitForSingleObject(lock, 0);
  bool result = false;
  if (acquired == WAIT_OBJECT_0 || acquired == WAIT_ABANDONED) {
    const RegistryEntry entry(install, KEY_QUERY_VALUE | KEY_SET_VALUE);
    if (entry.key) {
      const auto ordinary = Command(install, L"--interactive");
      const auto quiet = Command(install, L"--quiet");
      const auto update = L"\"" + (entry.location / L"Update.exe").wstring() + L"\" --uninstall";
      const bool ours = Equal(entry.ordinary, ordinary) && Equal(entry.quiet, quiet);
      const bool owned = (Equal(entry.ordinary, update) || Equal(entry.ordinary, ordinary)) &&
                         (Equal(entry.quiet, update + L" --silent") || Equal(entry.quiet, quiet));
      std::error_code error;
      if (ours && !refresh && fs::is_regular_file(install.entry, error)) {
        result = true;
      } else if (owned && SyncExecutable(install)) {
        result = (Equal(entry.quiet, quiet) || WriteValue(entry.key, L"QuietUninstallString", quiet)) &&
                 (Equal(entry.ordinary, ordinary) || WriteValue(entry.key, L"UninstallString", ordinary));
      }
    }
    ReleaseMutex(lock);
  }
  CloseHandle(lock);
  return result;
}

bool IsRunning() {
  const auto install = Find(ExecutablePath().parent_path().parent_path().parent_path());
  if (!install) return false;
  const HANDLE event = OpenEventW(SYNCHRONIZE, FALSE, install->RunningEvent().c_str());
  if (!event) return false;
  CloseHandle(event);
  return true;
}

UINT CloseWindowMessage() {
  static const UINT message = RegisterWindowMessageW(L"DreamFlutter.CloseForUninstall");
  return message;
}
}  // namespace DreamFlutterUninstall
