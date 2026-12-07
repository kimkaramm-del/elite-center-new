import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

typedef JsonMap = Map<String, dynamic>;

class RemoteConfigException implements Exception {
  const RemoteConfigException(this.message);

  final String message;
}

class RemoteAppConfig {
  const RemoteAppConfig({
    required this.configVersion,
    required this.environment,
    required this.apiBaseUrl,
    required this.firebase,
    required this.google,
    required this.features,
    required this.cachePolicy,
    required this.maintenanceMode,
  });

  final int configVersion;
  final String environment;
  final String apiBaseUrl;
  final JsonMap firebase;
  final JsonMap google;
  final JsonMap features;
  final JsonMap cachePolicy;
  final bool maintenanceMode;
}

class RemoteConfigService {
  RemoteConfigService._();

  static final RemoteConfigService instance = RemoteConfigService._();
  static const _cacheKey = 'elite-center:remote-config:last-good';
  static const _bootstrapUrl = String.fromEnvironment(
    'REMOTE_CONFIG_URL',
    defaultValue: 'https://elite-center-backend.onrender.com/config.json',
  );
  static const _requestTimeout = Duration(seconds: 8);
  static const _minimumSupportedConfigVersion = 1;

  RemoteAppConfig? _current;
  RemoteAppConfig get current => _current ?? _fallback;

  RemoteAppConfig get _fallback => const RemoteAppConfig(
    configVersion: 1,
    environment: 'production',
    apiBaseUrl: 'https://elite-center-backend.onrender.com',
    firebase: <String, dynamic>{},
    google: <String, dynamic>{},
    features: <String, dynamic>{
      'studentLogin': true,
      'teacherLogin': true,
      'notifications': true,
    },
    cachePolicy: <String, dynamic>{
      'ttlSeconds': 300,
      'maxStaleSeconds': 2592000,
    },
    maintenanceMode: false,
  );

  Future<RemoteAppConfig> initialize({bool forceRefresh = false}) async {
    final cached = await _readCache();
    if (cached != null) _current = cached;
    if (!forceRefresh && cached != null) {
      final age = DateTime.now().difference(
        DateTime.fromMillisecondsSinceEpoch(
          await _readCacheSavedAt(),
        ),
      );
      final ttl = Duration(
        seconds: (cached.cachePolicy['ttlSeconds'] as num? ?? 300).toInt(),
      );
      if (age <= ttl) return cached;
    }

    try {
      final response = await http
          .get(Uri.parse(_bootstrapUrl), headers: const {
            'accept': 'application/json',
          })
          .timeout(_requestTimeout);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw RemoteConfigException(
          'Remote configuration returned HTTP ${response.statusCode}.',
        );
      }
      final decoded = jsonDecode(response.body);
      if (decoded is! Map<String, dynamic>) {
        throw const RemoteConfigException(
          'Remote configuration root must be a JSON object.',
        );
      }
      final parsed = _parseAndValidate(decoded);
      await _writeCache(parsed);
      _current = parsed;
      return parsed;
    } on TimeoutException {
      if (cached != null) return cached;
    } on http.ClientException catch (error) {
      debugPrint('Remote config fetch failed: $error');
      if (cached != null) return cached;
    } on FormatException catch (error) {
      debugPrint('Remote config JSON is malformed: $error');
      if (cached != null) return cached;
    } on PlatformException catch (error) {
      debugPrint('Remote config cache is unavailable: $error');
    } on RemoteConfigException catch (error) {
      debugPrint('Remote config rejected: ${error.message}');
      if (cached != null) return cached;
    }
    return _fallback;
  }

  RemoteAppConfig _parseAndValidate(JsonMap json) {
    final version = json['configVersion'];
    if (version is! int || version < _minimumSupportedConfigVersion) {
      throw const RemoteConfigException(
        'Unsupported remote configuration version.',
      );
    }
    final apiBaseUrl = json['apiBaseUrl'];
    if (apiBaseUrl is! String) {
      throw const RemoteConfigException('apiBaseUrl is missing.');
    }
    final uri = Uri.tryParse(apiBaseUrl);
    if (uri == null || !uri.hasScheme || !uri.hasAuthority) {
      throw const RemoteConfigException('apiBaseUrl is invalid.');
    }
    if (json['environment'] == 'production' && uri.scheme != 'https') {
      throw const RemoteConfigException(
        'Production apiBaseUrl must use HTTPS.',
      );
    }
    final firebase = json['firebase'];
    final google = json['google'];
    final features = json['features'];
    final cachePolicy = json['cachePolicy'];
    if (firebase is! Map ||
        google is! Map ||
        features is! Map ||
        cachePolicy is! Map) {
      throw const RemoteConfigException(
        'Required configuration objects are missing.',
      );
    }
    final ttl = cachePolicy['ttlSeconds'];
    final maxStale = cachePolicy['maxStaleSeconds'];
    if (ttl is! int || ttl < 30 || maxStale is! int || maxStale < 300) {
      throw const RemoteConfigException('Cache policy is invalid.');
    }
    if (json['maintenanceMode'] is! bool) {
      throw const RemoteConfigException('maintenanceMode is invalid.');
    }

    return RemoteAppConfig(
      configVersion: version,
      environment: json['environment'] as String? ?? 'production',
      apiBaseUrl: apiBaseUrl,
      firebase: Map<String, dynamic>.from(firebase),
      google: Map<String, dynamic>.from(google),
      features: Map<String, dynamic>.from(features),
      cachePolicy: Map<String, dynamic>.from(cachePolicy),
      maintenanceMode: json['maintenanceMode'] as bool,
    );
  }

  Future<RemoteAppConfig?> _readCache() async {
    try {
      final preferences = await SharedPreferences.getInstance();
      final raw = preferences.getString(_cacheKey);
      if (raw == null) return null;
      final decoded = jsonDecode(raw);
      if (decoded is Map &&
          decoded['savedAt'] is int &&
          decoded['config'] is Map) {
        return _parseAndValidate(
          Map<String, dynamic>.from(decoded['config'] as Map),
        );
      }
    } on FormatException catch (error) {
      debugPrint('Discarding malformed cached remote config: $error');
    } on RemoteConfigException catch (error) {
      debugPrint('Discarding incompatible cached remote config: ${error.message}');
    } on PlatformException catch (error) {
      debugPrint('Unable to read remote config cache: $error');
    }
    return null;
  }

  Future<int> _readCacheSavedAt() async {
    try {
      final raw =
          (await SharedPreferences.getInstance()).getString(_cacheKey);
      final decoded = raw == null ? null : jsonDecode(raw);
      if (decoded is Map && decoded['savedAt'] is int) {
        return decoded['savedAt'] as int;
      }
    } on Exception {
      // The cache age check is best-effort.
    }
    return 0;
  }

  Future<void> _writeCache(RemoteAppConfig config) async {
    final raw = jsonEncode({
      'savedAt': DateTime.now().millisecondsSinceEpoch,
      'config': {
        'configVersion': config.configVersion,
        'environment': config.environment,
        'apiBaseUrl': config.apiBaseUrl,
        'firebase': config.firebase,
        'google': config.google,
        'features': config.features,
        'cachePolicy': config.cachePolicy,
        'maintenanceMode': config.maintenanceMode,
      },
    });
    try {
      await (await SharedPreferences.getInstance()).setString(_cacheKey, raw);
    } on PlatformException catch (error) {
      debugPrint('Unable to persist remote config: $error');
    }
  }
}
