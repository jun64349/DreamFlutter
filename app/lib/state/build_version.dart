const appVersion = String.fromEnvironment('DREAMFLUTTER_VERSION', defaultValue: '2.0.0-internal.clean.1');
const appBuild = String.fromEnvironment('DREAMFLUTTER_BUILD', defaultValue: '33');

bool isCleanPlatformVersion(String version) =>
    RegExp(r'^\d+\.\d+\.\d+-internal\.clean\.\d+$').hasMatch(version);
