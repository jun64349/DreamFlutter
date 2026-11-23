import 'package:pi_rpc/pi_rpc.dart';

import 'backend.dart';
import 'desktop_plugins.dart';

const learningTitleLimit = 120;
const learningMaterialLimit = 30000;
const learningAnswerLimit = 2000;

enum LearningProgress {
  material('待讲解'),
  questions('待作答'),
  answered('待反馈'),
  reviewed('已反馈');

  const LearningProgress(this.label);
  final String label;
}

class LearningSummary {
  LearningSummary(Json row)
    : id = row['id'] as String,
      title = row['title'] as String,
      updatedAt = row['updatedAt'] as int,
      progress = LearningProgress.values.byName(row['status'] as String);

  final String id, title;
  final int updatedAt;
  final LearningProgress progress;
}

class LearningRecord extends LearningSummary {
  LearningRecord(super.row)
    : content = row['content'] as String,
      explanation = row['explanation'] as String?,
      questions = (row['questions'] as List).cast<String>(),
      answers = (row['answers'] as List).cast<String>(),
      feedback = row['feedback'] as String?;

  final String content;
  final String? explanation, feedback;
  final List<String> questions, answers;
}

typedef LearningRequest = ({String action, String recordId});

class LearningOverview {
  LearningOverview(Json data)
    : difficulty = data['difficulty'] as String,
      records = (data['records'] as List)
          .map((row) => LearningSummary(asJsonMap(row))).toList(),
      activeRequest = switch (data['activeRequest']) {
        {'action': final String action, 'recordId': final String recordId} =>
          (action: action, recordId: recordId),
        _ => null,
      };

  final String difficulty;
  final List<LearningSummary> records;
  final LearningRequest? activeRequest;
}

class LearningAssistant {
  const LearningAssistant(this.backend);
  final AgentBackend backend;

  static final id = DesktopModuleView.learningAssistant.id;

  Stream<Json> get changes => backend.events.where(
    (event) => event['event'] == 'modules.changed' && event['id'] == id,
  );

  Future<Json> _call(String method, [Json args = const {}]) async =>
      asJsonMap(await backend.call(method, {'id': id, ...args},
        method == 'modules.learn'
            ? const Duration(seconds: 180)
            : const Duration(seconds: 60),
      ));

  Future<LearningOverview> overview() async =>
      LearningOverview(await _call('modules.state'));

  Future<LearningOverview> setDifficulty(String difficulty) async =>
      LearningOverview(await _call('modules.settings', {'difficulty': difficulty}));

  Future<LearningRecord> _record(String method, Json args) async =>
      LearningRecord(asJsonMap((await _call(method, args))['record']));

  Future<LearningRecord> add(String title, String content) =>
      _record('modules.action', {'action': 'add', 'title': title, 'content': content});

  Future<LearningRecord> get(String recordId) =>
      _record('modules.action', {'action': 'get', 'recordId': recordId});

  Future<LearningRecord> learn(LearningRequest request, List<String>? answers) =>
      _record('modules.learn', {
        'action': request.action, 'recordId': request.recordId,
        'answers': ?answers,
      });

  Future<void> cancel(String recordId) =>
      _call('modules.action', {'action': 'cancel', 'recordId': recordId});
}
