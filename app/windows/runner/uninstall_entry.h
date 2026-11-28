#pragma once

#include <windows.h>
#include <filesystem>
#include <optional>
#include <string>

namespace DreamFlutterUninstall {
struct Installation {
  std::filesystem::path root;
  std::filesystem::path entry;
  std::wstring pack_id;
  std::wstring title;
  std::wstring mutex;
  std::wstring RunningEvent() const { return mutex + L"-running"; }
};

std::filesystem::path ExecutablePath();
std::optional<Installation> Find(const std::filesystem::path& root);
bool IsRegistered(const Installation& install);
bool Register(const std::filesystem::path& root, bool refresh);
bool IsRunning();
UINT CloseWindowMessage();
}  // namespace DreamFlutterUninstall
