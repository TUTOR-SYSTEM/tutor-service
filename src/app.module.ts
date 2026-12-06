import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { resolveJwtAccessSecret } from './packages/configs/jwt-sign.config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { UserModule } from './features/user/user.module';
import { AgentsModule } from './features/agents/agents.module';
import { AttendanceModule } from './features/attendance/attendance.module';
import { ChapterModule } from './features/chapter/chapter.module';
import { ChatModule } from './features/chat/chat.module';
import { ClassModule } from './features/class/class.module';
import { CurriculumModule } from './features/curriculum/curriculum.module';
import { DashboardModule } from './features/dashboard/dashboard.module';
import { ExerciseModule } from './features/exercise/exercise.module';
import { CourseProgressModule } from './features/course-progress/course-progress.module';
import { ApiRoutesModule } from './features/api-routes/api-routes.module';
import { LessonModule } from './features/lesson/lesson.module';
import { ReportModule } from './features/report/report.module';
import { ScheduleModule } from './features/schedule/schedule.module';
import { SessionModule } from './features/session/session.module';
import { TutorSettingsModule } from './features/tutor-settings/tutor-settings.module';
import { TuitionModule } from './features/tuition/tuition.module';
import { JwtAuthGuard, LanguageGuard } from './packages/guards';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { RmqModule } from './features/rabbitmq/rmq.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    DatabaseModule,
    RmqModule,
    UserModule,
    ClassModule,
    CurriculumModule,
    ChapterModule,
    LessonModule,
    TuitionModule,
    ScheduleModule,
    SessionModule,
    TutorSettingsModule,
    ExerciseModule,
    CourseProgressModule,
    ApiRoutesModule,
    AttendanceModule,
    DashboardModule,
    AgentsModule,
    ReportModule,
    ChatModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: resolveJwtAccessSecret(config),
        signOptions: { expiresIn: '1h' },
      }),
    }),
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: LanguageGuard,
    },
  ],
})
export class AppModule {}
