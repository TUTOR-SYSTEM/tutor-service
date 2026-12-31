-- AlterEnum: gia sư đang chấm bài (học sinh được xoá file bài làm)
ALTER TYPE "exercise_status" ADD VALUE 'GRADING' AFTER 'SUBMITTED';
